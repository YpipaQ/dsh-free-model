/**
 * TRAE **1024 打卡抽奖**与**闲时折扣徽标**（2026-12-23 补齐，对齐上游）。
 *
 *     node scripts/channel-trae-lottery-promo-test.mjs
 *
 * ## 钉住的点
 *
 * ### 抽奖（`trae-lottery.ts`）
 * - `decideTraeLottery` 是**唯一**判据（不可逆写操作，判错会白烧机会）：
 *   `granted` 必须先于 `eligible/grantable` 检查（已抽过的日子 `grantable`
 *   通常也变 false，倒过来会把「今天已抽」误报成「不可参与」）。
 * - `readTraeBooleanish`：上游 `work_extra.grantable/granted` 是**字符串**
 *   `"true"`/`"false"` —— 客户端写 `=== true` 对字符串恒假（它自己的缺陷）。
 * - 拿不到 `eligible`/`grantable` ⇒ **fail-closed**（不可参与），不臆测。
 *
 * ### 闲时折扣（`trae.ts` + `model-promotions.ts`）
 * - `readTraeOffPeakDiscount` 只认 `data.off_peak`；**会员/补贴子键要跳过**
 *   （真机两者**不叠加**，当折扣并排画会凭空多打一折）。
 * - `windowsDeclared`：区分「没声明时段」与「声明了却读不懂」——后者不得当 24/7。
 * - 徽标在**读取时刻**求值（活动过期后不能还挂着折扣）。
 *
 * ### 接线（源码级）
 * `parseTraeConfigEntry` 必须真的调 `readTraeOffPeakDiscount` 并把结果带出；
 * adapter 必须重建 `promotionIndex` 并在 `listModels` 里给 `badge`。
 *
 * ## 边界
 *
 * 纯本地、不发网络；用合成数据（不写真实凭据）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-tlp-'))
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
const {
  decideTraeLottery, readTraeBooleanish, extractTraeCommercialActivities,
  readLotteryCredits, readTraeLotteryPrize, describeTraeLotteryPrize,
  readTraeOffPeakDiscount, traePromotionCandidate, promotionBadgeFor,
  TRAE_CHECKIN_LOTTERY_ACTIVITY_ID,
} = pack
const srcDir = new URL('../vendor/channel-pack/src/', import.meta.url)
const readSrc = (name) => fs.readFileSync(new URL(name, srcDir), 'utf8')

const checks = []
const check = (name, fn) => { fn(); checks.push(name) }

// ── ① 抽奖判定 ───────────────────────────────────────────────
check('decideTraeLottery：全条件满足才 participate；已抽先于资格判', () => {
  const base = {
    activityId: TRAE_CHECKIN_LOTTERY_ACTIVITY_ID,
    activityType: 108, enabled: true,
    eligible: true, grantable: true, granted: false,
  }
  assert.equal(decideTraeLottery([base]).kind, 'participate')
  assert.equal(decideTraeLottery([{ ...base, granted: true }]).kind, 'already')
  // ⚠️ 先判 granted：即使 grantable 也 false，必须报 already 而不是 unavailable
  assert.equal(decideTraeLottery([{ ...base, granted: true, grantable: false }]).kind, 'already',
    '已抽过的日子 grantable 通常也变 false —— 顺序反了会把「已抽」误报成「不可参与」')
  // fail-closed：拿不到资格就不可参与
  assert.equal(decideTraeLottery([{ ...base, eligible: undefined }]).kind, 'unavailable')
  assert.equal(decideTraeLottery([{ ...base, grantable: undefined }]).kind, 'unavailable')
  assert.equal(decideTraeLottery([{ ...base, enabled: false }]).kind, 'unavailable')
  assert.equal(decideTraeLottery([]).kind, 'unavailable')
  assert.equal(decideTraeLottery(undefined).kind, 'unavailable')
  // 不在窗口内
  const past = { ...base, startTimeMs: 1, endTimeMs: 2 }
  assert.equal(decideTraeLottery([past], 1_000_000).kind, 'unavailable')
})

check('readTraeBooleanish：字符串 "true"/"false" 也要认（上游就是这么发的）', () => {
  assert.equal(readTraeBooleanish(true), true)
  assert.equal(readTraeBooleanish('true'), true)
  assert.equal(readTraeBooleanish(' TRUE '), true)
  assert.equal(readTraeBooleanish('false'), false)
  assert.equal(readTraeBooleanish('yes'), undefined, '不认识的字符串不能猜成 true')
  assert.equal(readTraeBooleanish(undefined), undefined)
  assert.equal(readTraeBooleanish(1), undefined)
})

check('extractTraeCommercialActivities：work_extra 里的字符串布尔要读对', () => {
  const body = {
    commercial_activities: [{
      activity_id: 'checkin_1024', activity_type: 108, Enabled: true,
      start_time_ms: 100, end_time_ms: 200,
      work_extra: { eligible: 'true', grantable: 'true', granted: 'false' },
    }],
  }
  const out = extractTraeCommercialActivities(body)
  assert.ok(Array.isArray(out) && out.length === 1)
  assert.equal(out[0].activityId, 'checkin_1024')
  assert.equal(out[0].eligible, true)
  assert.equal(out[0].grantable, true)
  assert.equal(out[0].granted, false)
  assert.equal(extractTraeCommercialActivities({}), undefined, '形状不对要返回 undefined，不猜')
})

check('奖品如实转述：抽到券不能丢 prize_text；无字段不得编 0', () => {
  assert.equal(readLotteryCredits({ credits: 88 }), 88)
  assert.equal(readLotteryCredits({}), undefined, '读不到积分必须是 undefined，不是 0')
  const prize = readTraeLotteryPrize({
    work_extra: { coupon_face_amount_fen: 1000, prize_text: 'AI Build 专属抵扣券', prize_type: 2 },
  })
  assert.equal(prize.text, 'AI Build 专属抵扣券')
  assert.equal(prize.couponFaceAmountFen, 1000)
  const text = describeTraeLotteryPrize(prize)
  assert.match(text, /AI Build 专属抵扣券/)
  assert.match(text, /10 元/, '1000 分应换算成 10 元')
})

// ── ② 闲时折扣解析 ───────────────────────────────────────────
/**
 * 造一条带 `activity_discount` 的目录条目。
 *
 * @param over 放进 `data.off_peak` 的字段（倍率/折扣/时段…）。
 * @param discountOver 放进 `activity_discount` 的字段（`sub_key` 在这一层！）。
 */
const offPeakEntry = (over = {}, discountOver = {}) => ({
  display_contact_config: JSON.stringify({
    activity_discount: {
      enable: true,
      ...discountOver,
      data: {
        off_peak: {
          before_consumption_rate: 0.2,
          after_consumption_rate: 0.1,
          discount: 50,
          time_zone: 'Asia/Shanghai',
          time_windows: [{ start_minute: 0, end_minute: 1440, weekdays: [1, 2, 3, 4, 5, 6, 7] }],
          ...over,
        },
      },
    },
  }),
})

check('readTraeOffPeakDiscount：读出规则；会员/补贴子键必须跳过', () => {
  const d = readTraeOffPeakDiscount(offPeakEntry())
  assert.equal(d.beforeRate, 0.2)
  assert.equal(d.rate, 0.1)
  assert.equal(d.discountPercent, 50)
  assert.equal(d.timeZone, 'Asia/Shanghai')
  assert.equal(d.windowsDeclared, true)

  // 会员 / 补贴是「另一条付费路径」，不叠加 —— 当折扣画会凭空多打一折
  for (const subKey of ['off_peak_member_discount_18_9', 'off_peak_subsidy']) {
    assert.equal(readTraeOffPeakDiscount(offPeakEntry({}, { sub_key: subKey })), undefined,
      `子键 ${subKey} 必须跳过`)
  }
  assert.notEqual(readTraeOffPeakDiscount(offPeakEntry({}, { sub_key: 'off_peak_discount' })), undefined,
    '普通闲时子键要放行')
})

check('readTraeOffPeakDiscount：windowsDeclared 区分「没声明」与「声明了读不懂」', () => {
  // 声明了但元素读不懂 ⇒ 仍算「声明过」（展示层据此判不可用，不当 24/7）
  const badWindow = readTraeOffPeakDiscount(offPeakEntry({
    time_windows: [{ start_minute: 'oops', end_minute: null }],
  }))
  assert.equal(badWindow.windows.length, 0)
  assert.equal(badWindow.windowsDeclared, true, '声明了却读不懂必须 windowsDeclared=true')

  // 没声明 ⇒ false
  const noWindows = readTraeOffPeakDiscount(offPeakEntry({ time_windows: undefined }))
  assert.equal(noWindows.windowsDeclared, false)
  const emptyWindows = readTraeOffPeakDiscount(offPeakEntry({ time_windows: [] }))
  assert.equal(emptyWindows.windowsDeclared, false)
})

// ── ③ 徽标求值 ───────────────────────────────────────────────
check('traePromotionCandidate：真降价才有徽标；整十换「N 折」，不四舍五入', () => {
  const d = readTraeOffPeakDiscount(offPeakEntry())
  const p = traePromotionCandidate(d, 'm1', 'Asia/Shanghai')
  assert.ok(p !== undefined)
  const badge = promotionBadgeFor([p], Date.now())
  assert.equal(badge.text.zh, '闲时 5 折')
  assert.equal(badge.text.en, 'Off-peak 50% off')
  assert.equal(badge.tone, 'neutral')

  // 不降价（before === rate）不得画
  const same = traePromotionCandidate({
    beforeRate: 0.1, rate: 0.1, windows: [{ startMinute: 0, endMinute: 1440 }], windowsDeclared: true,
  }, 'm1')
  assert.equal(same, undefined, '没有真降价不能画折扣')

  // 非整十（33）退回不带数字的文案，不能编「3.3 折」
  const odd = traePromotionCandidate({
    beforeRate: 0.33, rate: 0.22, discountPercent: 33,
    windows: [{ startMinute: 0, endMinute: 1440 }], windowsDeclared: true,
  }, 'm1')
  const oddBadge = promotionBadgeFor([odd], Date.now())
  assert.equal(oddBadge.text.zh, '闲时折扣', '33% 不得四舍五入成折扣数字')
})

// ── ④ 源码级接线 ─────────────────────────────────────────────
check('源码：parseTraeConfigEntry 必须调 readTraeOffPeakDiscount 并把结果带出', () => {
  const src = readSrc('trae.ts')
  assert.match(src, /const offPeakDiscount = readTraeOffPeakDiscount\(entry\)/,
    '解析条目时必须算闲时折扣')
  assert.match(src, /\.\.\.offPeakDiscount === undefined \? \{\} : \{ offPeakDiscount \}/,
    '必须把 offPeakDiscount 带进 TraeRemoteModel')
  assert.match(src, /export const TRAE_UG_ACTIVITY_INFO_PATH/)
  assert.match(src, /export const TRAE_UG_ACTIVITY_ACTION_PATH/)
})

check('源码：adapter 必须重建 promotionIndex，并在 listModels 给 badge', () => {
  const src = readSrc('trae-adapter.ts')
  assert.match(src, /private promotionIndex: ReadonlyMap<string, ModelPromotion>/)
  assert.match(src, /this\.rebuildPromotionIndex\(models\)/, '目录落地时必须重建候选表')
  assert.match(src, /const badge = promotion === undefined \? undefined : promotionBadgeFor/,
    '必须在装配时刻求 badge')
  assert.match(src, /\.\.\.badge === undefined \? \{\} : \{ badge \}/, '缺席即不写 badge 键')
  assert.match(src, /nextPromotionEdgeAt\(/)
})

console.log('channel-trae-lottery-promo: 全部通过（' + checks.length + ' 组）')