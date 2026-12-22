/**
 * ★★★ **cordis 服务名冲突让位**（上游 52a269f4 移植）。
 *
 * ## 缺陷
 *
 * cordis 的 `Service` 注册是**先到先得**：同名服务第二次注册会抛
 *
 * ```
 * service "<name>" has been registered at <fiber>
 * ```
 *
 * 并且**打断整个 `apply()`** —— 插件半截加载：前面的渠道装好了、后面的全没有，
 * 面板里看着像「随机少了几个渠道」。
 *
 * 本插件与另一份同源插件（`dsh-our-free-model` / `channel-pack`）**服务名逐个相同**
 * （`traeAuth` / `qoderAuth` / `buddyAuth` … 以及 `accountPool`）。两者同时安装时
 * 每天都会撞，且报错位置取决于加载顺序 —— 极难定位。
 *
 * ## 做法
 *
 * 名字空闲 ⇒ **原样返回**（无冲突路径与改动前逐字节一致）；
 * 名字被占 ⇒ 让位到本插件命名空间 `codearts-auth:<name>`，自己照常工作。
 *
 * 判据用 `ctx.get(name, false)`（`strict = false`）：与 `provide()` 的抛错条件对齐
 * —— store 里有这个键就算占用，不论注册方 fiber 是否 active。
 *
 * ⚠️ 单测里的裸对象替身可能没有 `get`，此时按「空闲」处理以保持旧行为。
 */

/** 本插件的服务命名空间前缀（与 profile 条目 id 一致）。 */
const NAMESPACE = 'codearts-auth'

/** 读一个已注册服务；`strict = false` 让「未注册」返回 `undefined` 而不是抛错。 */
function readService(ctx: unknown, name: string): unknown {
  try {
    const get = (ctx as { get?: (n: string, strict?: boolean) => unknown }).get
    if (typeof get !== 'function') return undefined
    return get.call(ctx, name, false)
  } catch {
    return undefined
  }
}

/**
 * 解析要注册的服务名。
 *
 * @param ctx cordis 上下文。
 * @param desired 想用的裸名（如 `traeAuth`）。
 * @returns 空闲时返回 `desired` 本身；被占时返回 `codearts-auth:<desired>`。
 */
export function resolveServiceName(ctx: unknown, desired: string): string {
  return readService(ctx, desired) === undefined ? desired : `${NAMESPACE}:${desired}`
}

/**
 * 取**本插件自己的** `accountPool`。
 *
 * 优先命名空间名（冲突让位后的注册位），回退裸名（无冲突时的常规注册位）。
 *
 * ⚠️ **不能反过来「裸名优先」**：冲突场景下裸名属于**对方插件**，而两个池用的是
 * 不同存储文件（`channel-pack/state.json` vs 对方的 `jet-hub/state.json`）——
 * 读错池会串账号与开关状态，比读不到更糟。
 */
export function ownAccountPool<T = unknown>(ctx: unknown): T | undefined {
  return (readService(ctx, `${NAMESPACE}:accountPool`) ?? readService(ctx, 'accountPool')) as T | undefined
}

/** 本插件的命名空间前缀（供测试与文档引用）。 */
export const SERVICE_NAMESPACE = NAMESPACE