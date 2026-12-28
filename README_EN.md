# Model Access (dsh-free-model)

**A DSH plugin** (DeepSeek Harness · cordis bundle) · [中文](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/README.md)

[![npm](https://img.shields.io/npm/v/dsh-free-model.svg)](https://www.npmjs.com/package/dsh-free-model)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4C8BF5)](#)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/LICENSE)

> A trimmed fork of [`Ebony-Vinyl/dsh-our-free-model`](https://github.com/Ebony-Vinyl/dsh-our-free-model) **2.1.0** (commit `7e3a1da`).
> One lane survives: **bring your own account channels** — sixteen providers, plus a token dashboard,
> a per-request log and a local gateway. Upstream's anonymous free lane, the EAC co-paid lane, the
> aggregate lane, the token savers, the routing chains and the whole release/update channel are gone.
>
> ⚠️ The fork parent is **already at 2.3.0**, but nearly all of its later work sits in the lanes this fork
> deletes; **channel and model data come from the true upstream** (see "Credits and provenance" below).

| | |
| --- | --- |
| npm | **`dsh-free-model`** (same as the repository) |
| Settings entry | **模型接入** in Chinese, **Model Access** in English |
| Loader entry id | `our-free-model` — the settings namespace and the state directory hang off this id, so they do **not** move when the package name changes |
| State directory | `~/.dsh/our-free-model/` (0600) |

## Install

**CLI (plain dsh web) — recommended**

```bash
dsh plugin --profile web add dsh-free-model
```

Then **restart dsh once**: the host half lives inside the process, so only a restart loads the new
`index.js`; the browser half just needs a page refresh. `--profile` takes the profile you actually use
(`web` by default).

**Desktop (DSHEAC AIO)**: install through the **in-app plugin manager**. The desktop build gates the
profile before booting web — it only lets through links dsh itself created under `.dsh-module-fallback`,
and any other symlink or junction in the profile tree makes it refuse to start
(`PROFILE_UPGRADE_REQUIRED`). So **do not use `link:` dependencies and do not hand-make junctions**.

**Switching from upstream**: upstream publishes as `dsh-our-free-model`. Both packages use the loader
entry id `our-free-model`, so they **cannot be installed at the same time**:

```bash
dsh plugin --profile web remove dsh-our-free-model
dsh plugin --profile web add dsh-free-model
```

The state directory and the entry id are unchanged in this fork, so **accounts, credentials and the
outlet address survive the switch**.

**Uninstall / roll back**

```bash
dsh plugin --profile web remove dsh-free-model          # uninstall
dsh plugin --profile web add dsh-our-free-model         # roll back to upstream 2.1.0
```

> ⚠️ **Do not copy the checkout into `node_modules/<package>/` by hand.** Measured on 2026-10-11: such a
> copy is replaced from the lockfile — or pruned outright — by the next `pnpm install` the plugin manager
> runs (installing or removing *any* other plugin triggers one). To pin it long-term, use the registry
> (this package) or a `file:` dependency on a CLI web profile.

## Quick start

1. After the restart open **Settings → 模型接入 / Model Access** and log into each channel you want
   (browser authorization; the account pool and credit lookups live on the same card).
2. Every channel card lets you switch models on and off one by one, plus **show all / hide all** —
   **they may all start hidden**, and hidden models never reach the model picker.
3. Back in the chat composer's model picker the channel models appear grouped per product; pick one.

## What survives

Four settings pages (down from nine):

| Page | What it does |
| --- | --- |
| **Free channels** | Sixteen account cards — CodeArts, CodeBuddy / WorkBuddy (CN + intl), LobsterAI, Qoder / Qoder CN, TRAE, Cline, Loomy, Raccoon, MiniMax Code, ZCode, Gemini, **OfficeAce** (Huawei Cloud ModelArts, cloud-direct, no client install), **Accio Work** (Alibaba, standard OAuth + PKCE, IDE-free) and **Doubao** (ByteDance, web private protocol): browser login, account pool, renewal, credit lookup and one-click claim, daily auto check-in, per-model switches, balance. |
| **Dashboard** | The pack's own per-request token ledger: today / all-time usage, average throughput, TTFT, cache hit rate, success rate, account pivot, per-model table. |
| **Request log** | Every request in detail: result, duration, TTFT, speed, token breakdown; hover a failed row for the reason. |
| **Gateway** | The pack's local OpenAI-compatible gateway (switch, endpoint, key, model count), this plugin's LAN relay (bind address/port, its own key, rotation), and the egress-outlet section. |

## Known per-channel limitations

Not every channel has the same capabilities. Only differences that **affect real use** are listed:

| Channel | Limitation | Reason |
|---|---|---|
| **Doubao** | **No check-in**; capabilities **not verified against the live service** | Check-in needs `a_bogus` signing plus a CDP page session that launches a browser; that path is not ported (Doubao is excluded from auto check-in, and manual check-in is unavailable too). The protocol follows the upstream implementation, but no Doubao account was available ⇒ untested here |
| **ZCode** | **Auto check-in is off by default** | Every claim mints an Aliyun captcha (headful Chromium, rate-limited per device). Manual claim is available in the panel |
| **Hy-family models** (hy3 / hy4std / hy4flash) | **Prefix-cache hit rate is far below other models on the same channel** | A server-side difference, **not a plugin issue**: with the same adapter code and the same request construction, `deepseek-v4.1-flash` holds 98–99% while `hy4std` sits near 24% and `hy3` near 0.3% (measured across 152–3515 real requests). Long Hy-family sessions therefore incur more un-cached billing; prefer `deepseek-v4.1-flash` for context-heavy work |
| **OfficeAce / Accio** | Same shape as every other channel, no special limits | — |

⚠️ "Cache hit rate" means the cached share of input that the upstream reports in `usage`. That
number is **decided by the server**; the plugin only keeps one stable bucket per session
(`prompt_cache_key` takes the DSH session id) and reports the returned value unchanged. One
adapter reaching 99% on deepseek and single digits on the Hy family shows the difference is
model-side.

⚠️ "Auto check-in" only covers channels with a check-in endpoint that costs nothing. Channels
whose check-in has a cost (ZCode, Doubao) are excluded and are never attempted in the background.

## What was removed and why

| Removed | Why |
| --- | --- |
| **Free models** page: the anonymous opencode lane + Kilo free pool | Third-party grey channel (client impersonation + pooled public credentials); can break at any time. |
| **EAC models** page: the GitHub-gated co-paid lane | Depends on the repository owner's gateway and a star grant. |
| **Aggregate** page (76 bring-your-own-key providers) | Served by the plugin's own adapter, which this fork removes. |
| **Token savers** page | The compaction pipeline runs inside that same adapter. |
| **Routing** page (combo fallback chains) | Same adapter. |
| Announcement centre, self-updater, hot reload | Upstream release signatures did not verify; and a fork should not let a remote party swap its bytes. |
| Local forward listener (18899) and the LAN forward | They forwarded the deleted lane. |
| `packages/standalone/`, `worker/`, `feed/`, `catalog/` | All three satellite products `import` the deleted lane; keeping them means shipping code that can never run. |

Sizes: `src/` went from **58 modules to 5** (`store/key/chan-relay/egress/trust`), the host `index.js`
from **2343 to 684 lines**, the browser half `client.js` from **5992 to 2667 lines**, and the offline
suites from 45 to **59**. Every `animation` and `@keyframes` rule is gone as well.

## DSH version compatibility

The supported hosts are declared in `engines.dsh` in `package.json`. DSH reads that field alone
before importing the plugin (when it is present, the dsh ranges in `peerDependencies` are ignored),
and prereleases participate in the match:

```json
"dsh": ">=0.1.2-rc.1 <0.5.0-0"
```

The range covers the 0.1 (from `0.1.2-rc.1`), 0.2, 0.3 and 0.4 generations, bounded above by
`<0.5.0-0` so the unverified 0.5 line is not admitted early. This repository has verified hosts
**0.2.2-rc.5**, **0.3.0-alpha.1** and **0.4.0-rc.1** (0.4.0-rc.1 was tested to start and mount the
settings API). 3.4.2 is refused by 0.3.0-alpha.1 with `incompatible-version` because its old dsh
peer ranges stopped at 0.2.x; `scripts/version-test.mjs` matches the running host against the
declaration inside a DSH shell.

The trust fence resolves its admission service in two tiers:

| Host | What `connection.admit` reads | How this plugin resolves it |
|---|---|---|
| 0.2.2 line | `this.owner.get("webServer")` | The nested fiber is not ready ⇒ falls back to the `ctx.get('connection')` snapshot |
| **≥ 0.2.3 (including 0.3.0-alpha.1 / 0.4.0-rc.1)** | **`this.authentication.authenticate(request)`** | The nested `ctx.inject(['connection', 'connection.authentication'], …)` declares that key, so the read passes Cordis' strict validation |

⚠️ From 0.2.3 on, Cordis enforces **strict `inject` property validation**: reading a service key from
a fiber that never declared it throws `cannot get property "…" without inject`. The trust fence turns
that throw into `503 admission unavailable` (rendered as "cannot reach the plugin backend"), so on
0.2.3 a missing `connection.authentication` declaration means **every request is a 503**. The nested
fiber above only pends on its own and never holds up the rest of the plugin — the same shape used for
`webServer` and `credentials`/`commands`/`llm`. When the host mounts none of these services, the
fallback path behaves exactly as before.

From 0.3.0 on, a webServer route defaults to `auth: "required"`: the plugin's `/api/our-free-model`
prefix is admitted first by the host's admission (the browser cookie), then re-checked by the plugin's
own fence through the same `connection.admit`; an unauthenticated request is answered 401 at the host
layer. A composition that mounts no `connection.authentication` is answered 503 there, so the
plugin's structural fallback fence is never reached.

## Configuration

The only state file is `~/.dsh/our-free-model/settings.json` (0600); this fork reads three keys:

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

Other keys written by 2.1.0 (`enabled`, `forward`, `tokenSaver`, `aggregate`, `combos`,
`announcementsAcked`, …) are preserved but inert — `JsonStore` merges the file over the defaults, so
your outlet address and relay key survive an upgrade.

### HTTP surface

Everything goes through the trust fence, under `/api/our-free-model`:

```
GET  /summary              the document the four pages read (settings.egress / channels / version / outlet)
GET  /outlet               current outlet node and latency (a reading; failure is just a missing reading)
GET  /egress/url           the subscription URL itself — read only when the page asks to show/copy it
POST /settings             accepts the egress section only
GET  /chan-gateway         relay and gateway state (never the keys)
POST /chan-gateway/apply   change bind address/port
GET  /chan-gateway/key     the relay key, on demand
POST /chan-gateway/rotate  rotate the relay key
```

The dashboard and the request log **do not** go through here: the pack owns the per-request ledger and
the browser half talks to it over the shell's `connection` RPC (`usage.tokenLedger` /
`usage.tokenLedgerHistory`).

## Security

- **Credentials**: account tokens live in the pack's own credential store (`~/.dsh/.credentials.yaml`, 0600); the page never sees plaintext. The subscription URL is treated as a credential and read only when you ask to display it — ordinary payloads carry a masked host.
- **The LAN relay is the only listener facing outward**: off by default; when on it requires its own relay key (not shared with the local gateway key). **Anyone who can reach this machine can spend your channel quota** — enable it only on a trusted network, and firewall the source range if in doubt.
- **Trust fence**: the plugin's routes outrank the kernel's `/api`, so it carries the same admission check as the kernel — it reuses the composition's `connection` service when present, and otherwise falls back to a structural fence (loopback `Host`, no cross-site marker, same-origin `Origin`/`Referer`).
- **Egress audit**: see [`SECURITY-AUDIT.md`](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/SECURITY-AUDIT.md) — the verdict is **direct to each provider, no third-party relay, no telemetry**; it lists the sixteen providers' hosts with their TLS certificate subjects, the two non-vendor calls that carry no credentials, the local surface and the known risks. Re-run it with `node scripts/egress-audit.mjs --tls` (read-only; `--json` for machine output).

## Tests

```bash
npm test                            # 59 offline suites: no network, no quota
node scripts/host-smoke-test.mjs     # the host HTTP surface only
node scripts/client-lint.mjs         # the browser half only (dictionary keys, CSS reachability)
```

| Suite | Covers |
| --- | --- |
| `client-lint` | Browser half: registration, the two dictionaries agree key-for-key with no extras, every CSS rule is reachable, every emitted `ofm_*` class is defined |
| `client-render` | The four pages rendered for real against host-shaped payloads (catches references to deleted components) |
| `host-smoke` | The whole host HTTP surface: the four pages' data, outlet validation, relay key minting/rotation/persistence, **and that deleted routes 404** |
| `trust` / `chan-relay` / `egress` | Each host module's own contract |
| `channel-pack` / `channel-network` | Pack mounting, sixteen provider registrations, credits, image pricing, proxy and OAuth lifecycles |
| `channel-model-metadata` | The model metadata the picker reads: WorkBuddy's five efforts, Loomy `spark-x`'s window (**both the remote and fallback paths**), and the declared effort order with a default that must not flip |
| `channel-catalog` / `channel-catalog-heal` | Catalog-landing broadcast, `got` vs `complete`, bounded cold-start prewarm, and whether a **partial catalog heals** (real adapter, partial then complete) |
| `channel-gateway-source` | The gateway's synthesized messages carry a `source.kind` inside `dsh-llm`'s module-augmented vocabulary (**real gateway + real HTTP request**, read back from the `stream()` argument) |
| `channel-cline-dev` | Cline's models.dev catalog: `Accept-Encoding: br, gzip`, ETag conditional requests, **304 falling back to the previous result** (never an empty catalog), 60s timeout, and `supportsImage: false` preserved |
| `channel-officeace-lock` / `channel-officeace-login` | The ported OfficeAce channel: the login loop really goes through RPC (authorize URL → poll → token → persisted); the lock **decision and its execution** are asserted case by case (unlocked keeps the old path verbatim, locked-with-only-permanent must throw and never fall back to the pool) |
| `channel-accio` | The ported Accio channel: a callback-style login really goes through RPC (authorize page → local callback → token exchange → persisted under the **account's own ref**), plus the auto-renew table is asserted to cover accio / officeace (a missing entry = silently never renewed, with no log) |
| `channel-buddy-conv` | WorkBuddy/CodeBuddy: `send()` must emit three non-empty `X-Conversation-*` headers (without them, certain accounts get the whole channel dead on `400/11128` every turn); the channel-verification tier rotates accounts, **writes no cooldown**, and reports `PERMISSION_DENIED` pointing at the account; a single-account pool must not misreport `QUOTA_EXCEEDED`; 11140 still writes its cooldown |
| `channel-zcode-system-blocks` | ZCode's `system` array must stay at exactly 3 blocks (a 4th one ⇒ 405+3012); caller system goes into messages |
| `channel-zcode-405` | ZCode `405` is never retryable (classifying it as SERVER caused 5 pointless retries plus account-cooldown penalties) |
| `channel-codearts-ua-codes` | CodeArts inference UA override (Huawei WAF rejects the `deepseek-harness/` prefix) + three business codes classified separately |
| `channel-zcode-version-generation` | ZCode version and identity block must be the same generation (cross-generation means 405+3012 for every user) |
| `channel-cline-snapshot-suffix` | Cline models with date/snapshot suffixes inherit the base model's capabilities (otherwise image support and context window are lost) |
| `channel-doubao` | Doubao channel: deterministic device identity (rejects pre-verification ids) / cross-frame DSML normalisation / check-in exclusion |
| `channel-officeace-checkin` | OfficeAce daily check-in: failures must log and release the hourly slot (otherwise the hour is pinned and the day's 1000 points are lost) |
| `channel-accio-rotate` | Accio per-request account rotation (402/429 rotate+cooldown, 401 rotate *without* cooldown, 400 does not rotate) |
| `channel-trae-image-order` | TRAE: tool-result images must come after all `tool` messages (otherwise 4027 permanently breaks the session) |
| `channel-catalog-refresh` | Model catalogue self-refresh (10 adapters expose `refreshCatalog`, a 30-minute timer keeps it fresh, failures keep the old catalogue) |
| `channel-credit-exhausted` / `channel-tool-args` / `channel-expiry-terminal` | 14018 credit exhaustion must not fall back to 1h / tool args triage (truncated vs invalid) / save-failure after a successful refresh is terminal, with per-provider error classes |
| `channel-fingerprint` | Tencent content-fingerprint rewriting: missing the assistant-body case means a poisoned history replays every turn — the session is dead **and switching to any other Tencent model does not help**; the allowlist is exactly buddy/workbuddy; benign text is left intact |
| `channel-trae-cache-usage` | TRAE's SOLO `token_usage` → DSH `TokenUsage`: the cached share must be read and reduced exclusively (`prompt_tokens` includes cache, unlike Anthropic), and the three states (not reported / explicit zero / hit) must not collapse |
| `channel-cache-key` | The prefix-cache bucket key must come from `options.sessionId` **per request**. Freezing it into an instance constant makes the whole process share one random key (measured: hy4std 24% across concurrent sessions vs 98% for a single-session model); also covers CodeArts queue-status queries using the same session identity |
| `channel-codearts-context` | CodeArts context window must be **always present**: omitting `context` when the table misses leaves the UI with neither a context bar nor used-% (date-suffixed models are not in the static table — which is what triggers it); also pins that the lookup does not case-fold |
| `channel-upstream-followup` | Pins four upstream gaps: minimax balance `page_size` must be 100 (1000 is rejected with 400, leaving only 20 packs after the silent fallback) with a bare-request fallback; the trae request body must carry `session_id` (missing ⇒ promo models always `2001`) and root-level `tools.parameters` must be `object` (else `4027`); codearts DPoP `iat` backs off 60s (a fast local clock otherwise gives `STS5.1804`); buddy `refreshAll` must not skip on the pooled `refreshable` flag (one-way gate ⇒ never refreshed again after a mislabel) |
| `channel-upstream-batch2` | Collapses pathological repeated tool names (`GrepGrepGrep` → `Grep`, observed on codearts and other channels) while leaving normal names byte-identical; DSH authoring bare property tables must not be flattened to empty `properties` (parameters then vanish silently); credentials with raw control characters must parse without eating them (otherwise the whole account is skipped); qoder needs a header-phase budget (otherwise an endless "thinking" spinner after a retry) |
| `channel-trae-cooldown` | TRAE rate-limit cooldowns must be **tiered by error class**: 4011 recovers in minutes, so a one-hour cooldown compounds across models into \"every model unusable\" (4008 24h / 1005 12h / 4011 60s); also pins that stream errors carry the structured code on `cause` |
| `channel-account-test-notice` | The account 「Test」notice must read fields that **exist** (the failure reason is `message`; there is no `error`/`ms`) and must name **the model actually tested** — the probe deliberately targets the rate-limited model, so omitting the name makes a single-model limit look like an unusable account |
| `channel-trae-device-id` | TRAE chat requests must send a **uid-derived 15-digit `X-Device-Id`**: the login-generated 32-hex value reliably triggers an in-stream `4011` (HTTP stays 200, so a status-code check misreads it as \"success but empty\"); also pins same-source as the check-in header, stable per uid, isolated across uids, and a fallback when uid is absent |

The other 37 of upstream's 45 suites tested lanes this fork deletes. The suites run **from a checkout
only** — the npm package does not ship `scripts/`.

## The channel pack

`vendor/channel-pack/` is a complete sub-project (its own `package.json`, TypeScript sources, tests and
build script); `pack.js` is its bundle:

```bash
npm run channel-pack      # rebuild from vendor/channel-pack/src (needs esbuild)
```

Provenance, licence and what was changed are in `vendor/channel-pack/NOTICE.md`; OpenCode account
access is switched off when the pack mounts.

## Credits and provenance

This plugin has two distinct lineages, and **both are other people's work**. Stated plainly here.

### ① The host and the overall shape: `Ebony-Vinyl/dsh-our-free-model` (the fork parent)

This repository is a trimmed fork of it. **The host half, the vendoring of the channel pack, and the
directory layout this fork still uses all come from there:**

| What it did | Where |
| --- | --- |
| The original plugin implementation (host + browser half + pack mounting) | [`Ebony-Vinyl/dsh-our-free-model`](https://github.com/Ebony-Vinyl/dsh-our-free-model) |
| Vendored the pack into `vendor/` and renamed it to `channel-pack` (dropping the upstream codename) | commit `7bc8068` (2026-10-07, by Ebony-Vinyl) — inherited verbatim by this fork |
| Switched off upstream OpenCode account access when mounting (this fork keeps that switch) | same commit |
| Licence and copyright | MIT, © 2026 **Ebony-Vinyl** (see this repo's [`LICENSE`](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/LICENSE)) |

⚠️ It is **not the data source for channels or model data** — it does not refresh that vendored copy
from the true upstream below on any fixed cadence, so model lists are always checked against ②.

The **host half's skeleton** (`index.js` / `client.js` / `src/*.js`) is its work — that is this fork's
starting point. ⚠️ **As of this version we have taken no host-side fixes from its 2.2/2.3**: those
changes sit in lanes and pages this fork deletes (free lane, EAC, the desktop shell, the plugin-upgrade
page), so they do not port. If it later lands a host fix in a lane we keep, we port it on its own.

One place where the **two upstreams disagree** is worth naming: for the gateway's own message
source identity, the parent uses `{ kind: 'plugin:dsh-openai-gateway' }` while the gitee upstream uses
a bare `kind` plus a `declare module` augmentation. This fork **chose the latter** — `dsh-llm` 0.2
deleted the shared `plugin` wrapper (verbatim: "no shared catch-all `plugin` kind"), and all ~20
`MessageSourceMap` augmentations in the harness use bare kebab-case with **no `plugin:` prefix
precedent**. The reasoning and the measurements are in the
`vendor/channel-pack/src/openai-gateway/messages.ts` comments.

### ② Channel and model data: Jet's channel pack (the true upstream)

Everything in `vendor/channel-pack/` — **the sixteen account channels' login, account pools,
credential renewal, credit claiming, model blacklists and the OpenAI gateway** — comes from one
upstream project. That is where this plugin's actual value lives:

- **Gitee repository**: `iJetLi/deepseek-harness-codearts` (upstream has since renamed it to **`dsh-providers-hub`**)
- **Author**: **Jet** (`iJetLi`)
- **Licence and copyright**: MIT, © 2026 **Jet** (see `vendor/channel-pack/LICENSE`)
- Commit absorbed by this fork: `345f0a07b22713c0ae189ca7d8b97ec4f64626c6` (2026-10-06); provenance and rebuild steps are in `vendor/channel-pack/NOTICE.md`

What we do on top is **surgical catch-up**: the current model efforts, the `spark-x` context window,
the declared effort order, and the catalog completeness/broadcast/prewarm work were all ported by
following Jet's measured findings one by one (the evidence for each change is in the source comments).
**Without his implementation, this plugin would not exist.**

Thanks too to the other contributors on both sides: these are multi-person projects, and the measured
records in their `git log` (browser captures, real-account retests, error-code attribution) are the
real reason these channels work at all.

## License

This repository is MIT (see [`LICENSE`](https://github.com/YpipaQ/dsh-free-model/blob/slim-channels-only/LICENSE));
the vendored channel pack is covered by `vendor/channel-pack/LICENSE` (© Jet) and `NOTICE.md`. All channel
accounts, quotas and credit rules belong to their providers — follow their terms of service.
| `channel-credential-persist` | Hardens the refresh-then-save ordering: a failed write burns the single-use `refresh_token` (Huawei STS answers `STS5.1806 has been used`), so the value must be **retried → parked in a 0600 recovery file → replayed on next start**, and only a total failure is terminal |
| `channel-trae-model-access` | TRAE per-account **membership**: a model's `access.identity_list` decides whether an identity may call it; `1005` must be recorded as `membership` (**not** a rate limit, never written to `modelRateLimits`), and an empty list / disabled feature / failed identity lookup must never be read as "no permission" |
| `channel-trae-request-stability` | TRAE request module aligned with upstream: `4006`/`4027` are deterministic failures (landing in `SERVER` would retry six times and amplify risk control); structural HTTP `1005` reads as `hard-plan`; empty-SSE retry is remembered **per account**; HTTP and in-stream paths share `rotate()`/`tried`; `resolveSoloDeviceId` derives only from a **numeric** uid; catalog allow-list accepts PascalCase |
| `channel-trae-raw-chat` | TRAE chat moved to **raw_chat v2** (`/api/ide/v2/llm_raw_chat`): the old endpoint hard-truncates completions at 16000 tokens; the new one uses the full budget via the `__dev`/`__max` model-name details. Needs the new IDE version and routing headers; **falls back** to the old endpoint when the catalog declares no detail name (never guessed); Max mode accepts only `__max` |
| `channel-usage-totals` | usage accounting: `inputTokens` must subtract `cacheWriteTokens` (`prompt_tokens_details` is a breakdown of `prompt_tokens`), and `totalTokens` must be input + output + cacheRead + cacheWrite (buddy / codearts / lobsterai / openai-compat / minimax / trae) |
| `channel-doubao-effort-name` | Doubao declares reasoning efforts with **numeric ids** (3..7); the gateway maps them to OpenAI canonical names (`3→low` … `7→max`) only when `provider === 'doubao'` — otherwise `openai_efforts` is empty and a client asking for `low` reads as unexpressible |
| `channel-trae-reasoning-only` | When TRAE `deepseek-v4.1-flash-1214` ends with only reasoning (no prose, no tool calls) upstream still reports `stop` — it must not read as a normal completion and gets the dedicated `TRAE_REASONING_ONLY` code (not `EMPTY_RESPONSE`, which would make the host replay a consumed turn); other models are unaffected |
| `channel-trae-checkin-headers` | TRAE check-in headers aligned with the official client (`Content-Type` + `Authorization` + 5 device headers; the old code sent 21 headers, several of which the client never sends) and the status/claim bodies carry `req_source: 2` (SOLO identity); the balance call uses the same constant |
| `channel-trae-quota-classify` | TRAE quota classification: `quota` is matched case-insensitively; 5xx responses are never read as quota exhaustion just for mentioning `quota` (they are `server`: rotate and retry, no one-hour lock); 4008 carries a verifiable hint on both the in-stream and HTTP paths |
| `channel-trae-model-merge` | TRAE **keeps the larger Dev context window** when the same model appears in several channels (measured 116K vs 200K; the old code drifted with catalog order); when every account is rate-limited it calls `throwIfAllAccountsRateLimited` and raises `QUOTA_EXCEEDED` instead of a misleading `MISSING_CREDENTIAL` plus a useless refresh |
| `channel-trae-compat` | TRAE compatibility and check-in auth rejection: exchange accepts `Result`/`result`/bare object; catalog accepts `function_configs` and a `data` envelope; check-in `1001`/`not able to authenticate you` classifies as `Identity` (60s); 403 business rejections (hard-plan/quota/identity) do not trigger a credential refresh |
| `channel-buddy-model-evict` | Buddy / WorkBuddy model list follows the **server-returned catalog**: when the remote catalog is complete, fallback entries no longer returned by the server are dropped (no more "model is gone but still in the list"); incomplete catalogs keep the fallback as a safety net |
| `channel-account-order` | Manual account ordering with ▲▼ buttons: each move sends the provider's **full** id list in target order to `account.reorder`; first-row ▲ and last-row ▼ are disabled; failures surface and reload the list; no buttons when a provider has one account |
| `channel-trae-lottery-promo` | TRAE 1024 check-in lottery (irreversible write: `granted` checked before eligibility, `work_extra` string booleans accepted, fail-closed on missing eligibility, prize reported verbatim) and **off-peak badge** (only `data.off_peak`, member/subsidy sub-keys skipped, `windowsDeclared` separates \"not declared\" from \"unreadable\", badge evaluated at read time) |
| `channel-service-name` | cordis service-name yield: with the sibling plugin installed the bare names (`traeAuth`, `qoderAuth`, `accountPool`, …) are taken first, and a duplicate registration throws and **aborts the whole `apply()`** ⇒ yield to `codearts-auth:<name>` (byte-identical when free); `ownAccountPool` must prefer its own namespace (the two pools are different files, reading the wrong one mixes accounts) |
| `channel-upstream-2026-12-22` | Ports two substantive upstream fixes: Doubao `need_deep_think` must be `item_id` (the old code sent 0 when no effort was given ⇒ upstream fell back to its **default model**, billing another one); CodeArts business codes must accept **numeric strings** and activity/claim/confirm endpoints must require an envelope (the old code read `"40302"` as "no code" ⇒ reported a failed claim as success) |
