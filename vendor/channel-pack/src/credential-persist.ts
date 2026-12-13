/**
 * ★★★ **续期结果的安全落盘**（本仓库 2026-12-13 新增）。
 *
 * ## 为什么需要这个模块
 *
 * 各家 `*-auth.ts` 的续期时序都是「**先换新 token，再写回凭据**」：
 *
 * ```ts
 * const refreshed = await this.refreshCredential(credential)  // ← 旧 refresh_token 在这一步被消费
 * await this.ctx.credentials.set(ref, JSON.stringify(refreshed)) // ← 这步失败会出什么事？
 * ```
 *
 * 华为 STS、以及大多数 OAuth 实现，`refresh_token` 是**一次性轮换**的：兑换成功的
 * 那一刻旧的即作废，必须同时保存新的。若第二步抛错（磁盘满、权限、进程被杀、
 * 存储提供方瞬时故障），就得到：
 *
 * - 旧 token：已被消费 ⇒ 下次续期必撞 `STS5.1806 the refresh token has been used`；
 * - 新 token：只存在于这次函数调用的栈上 ⇒ 随进程消失；
 * - ⇒ **账号永久失效，只能重新登录**，而用户完全不知道发生了什么。
 *
 * 线上症状是「用着好好的，某天突然 401 / `APIG.0602 security token has expired`」，
 * 日志里连一条错误都没有（因为失败发生在续期流程的尾部）。
 *
 * ## 本模块做什么
 *
 * 把「写回」这一步变成**不会静默丢数据**的操作：
 *
 * 1. 正常 `set`；
 * 2. 失败 ⇒ 立刻**重试一次**（瞬时故障占多数，重试成本极低）；
 * 3. 仍失败 ⇒ 把新凭据写进 `<home>/channel-pack/credential-recovery/<ref>.json`
 *    （0600），并**留下醒目的 error 日志**；
 * 4. 下次进程启动时，`drainCredentialRecovery()` 把恢复文件里的值**补写回**
 *    正式存储，成功后删除恢复文件。
 *
 * ⚠️ **恢复文件本身也可能写不成**（比如整个磁盘只读）。这时把新凭据的**指纹**
 * （而不是内容）打进日志，至少让排查者知道「哪些账号的 token 被烧掉了」。
 *
 * ⚠️ **不吞异常**：第 3 步失败后仍然 `return` 一个「已尽力」的结果，但调用方
 * 必须知道这次续期没有真正落盘 —— 由返回值里的 `recovered` 字段表达，
 * 而不是抛异常（抛异常会让调用方把它当作「续期失败」，进而错误地标记
 * `refreshable: false`，而实际上新 token 是好的、只是没存下来）。
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 一次「尽力保存」的结果。 */
export interface CredentialPersistOutcome {
  /**
   * - `stored`   —— 正常写回正式存储；
   * - `retried`  —— 首次失败、重试成功；
   * - `recovered`—— 两次都失败，已落到恢复文件（下次启动会补写）；
   * - `lost`     —— 连恢复文件都写不成（最坏情况，已留痕）。
   */
  status: 'stored' | 'retried' | 'recovered' | 'lost'
  /** 每次失败的原始错误，按发生顺序。 */
  errors: Error[]
}

/** 落盘失败时的恢复目录名（相对 `<home>/channel-pack/`）。 */
const RECOVERY_DIR = 'credential-recovery'

const toError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value))

/**
 * 把新凭据安全地写回存储。
 *
 * @param set 实际的写入函数（通常是 `(value) => ctx.credentials.set(ref, value)`）。
 *   以函数形式传入而不是直接收 `ctx`，这样本模块不依赖 cordis 服务形状，便于单测。
 * @param value 要写入的凭据 JSON 字符串。
 * @param options.refName 凭据 ref 名，用于恢复文件名与日志。
 * @param options.home 状态目录（通常是 `channel-pack` 的 home）；缺失时跳过恢复文件。
 * @param options.log 日志出口；至少要有 `error`。
 * @param options.retryDelayMs 重试前的等待（默认 50ms，够让瞬时故障恢复）。
 * @returns 结果；**不抛异常** —— 是否成功由 `status` 表达。
 */
export async function persistCredentialSafely(
  set: (value: string) => Promise<void>,
  value: string,
  options: {
    refName: string
    home?: string
    log?: {
      error?: (message: string) => void
      warn?: (message: string) => void
    }
    retryDelayMs?: number
  },
): Promise<CredentialPersistOutcome> {
  const errors: Error[] = []

  // ① 首次写入
  try {
    await set(value)
    return { status: 'stored', errors }
  } catch (error) {
    errors.push(toError(error))
  }

  // ② 重试一次 —— 瞬时故障（EBUSY、偶发 EACCES、存储提供方抖动）占多数
  const delay = options.retryDelayMs ?? 50
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
  try {
    await set(value)
    options.log?.warn?.(
      `[credential] ${options.refName} 首次落盘失败、重试成功（错误：${errors[0]?.message ?? ''}）`,
    )
    return { status: 'retried', errors }
  } catch (error) {
    errors.push(toError(error))
  }

  // ③ 两次都失败 ⇒ 落恢复文件。**必须在返回前尽一切可能保住新 token**：
  //    旧 refresh_token 已经被消费，丢了这份值就只能重新登录。
  const recoveryPath = await writeRecoveryFile(options, value, errors)
  if (recoveryPath !== undefined) {
    options.log?.error?.(
      `[credential] ${options.refName} 连续两次落盘失败，新凭据已写入恢复文件 `
      + `${recoveryPath}；下次启动会自动补写。请在补写完成前不要再用该账号续期。`,
    )
    return { status: 'recovered', errors }
  }

  // ④ 连恢复文件都写不成 —— 最坏情况。把指纹打进日志，至少能事后对账。
  options.log?.error?.(
    `[credential] ${options.refName} 落盘与恢复文件均失败，新凭据可能已丢失`
    + `（旧 refresh_token 可能已被消费，排查时可据此判断是否需要重新登录）。`
    + `指纹=${fingerprint(value)} 错误=${errors.map((e) => e.message).join(' | ')}`,
  )
  return { status: 'lost', errors }
}

/** 极短的非可逆指纹：够区分两份凭据，又不泄漏内容。 */
export function fingerprint(value: string): string {
  // FNV-1a 32 位：对体积只有几十 KB 的凭据串足够，且不引入 crypto 依赖。
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** 恢复文件路径（对 ref 名做文件系统安全化）。 */
function recoveryFilePath(home: string, refName: string): string {
  const safe = refName.replace(/[^A-Za-z0-9._-]/g, '_')
  return path.join(home, RECOVERY_DIR, `${safe}.json`)
}

async function writeRecoveryFile(
  options: { refName: string; home?: string },
  value: string,
  errors: Error[],
): Promise<string | undefined> {
  if (options.home === undefined || options.home === '') return undefined
  const file = recoveryFilePath(options.home, options.refName)
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    // 0600：里面是明文凭据（含 refresh_token），不能给同机其它用户读。
    await writeFile(file, JSON.stringify({
      refName: options.refName,
      savedAt: new Date().toISOString(),
      errors: errors.map((e) => e.message),
      value,
    }), { mode: 0o600 })
    return file
  } catch {
    return undefined
  }
}

/**
 * 启动时补写恢复文件。
 *
 * 对每个 `<ref>.json`：读出 `value` 再 `set` 一次；成功即删除该文件。
 * 单个失败不影响其它条目，并且**保留文件**以便下次再试。
 *
 * @returns 补写成功 / 失败 / 目录里本来就没有条目的摘要（供日志与测试断言）。
 */
export async function drainCredentialRecovery(
  set: (refName: string, value: string) => Promise<void>,
  options: {
    home?: string
    log?: { error?: (message: string) => void; info?: (message: string) => void }
  },
): Promise<{ restored: string[]; failed: string[] }> {
  const restored: string[] = []
  const failed: string[] = []
  if (options.home === undefined || options.home === '') return { restored, failed }

  const dir = path.join(options.home, RECOVERY_DIR)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return { restored, failed }   // 目录不存在 = 没有待补写条目，属正常
  }

  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = path.join(dir, name)
    try {
      const raw = await readFile(file, 'utf8')
      const parsed = JSON.parse(raw) as { refName?: unknown; value?: unknown }
      const refName = typeof parsed.refName === 'string' ? parsed.refName : ''
      const value = typeof parsed.value === 'string' ? parsed.value : ''
      if (refName === '' || value === '') { failed.push(name); continue }
      await set(refName, value)
      await rm(file, { force: true })
      restored.push(refName)
      options.log?.info?.(
        `[credential] 已补写恢复文件里的凭据：${refName}（该账号无需重新登录）`,
      )
    } catch (error) {
      failed.push(name)
      options.log?.error?.(
        `[credential] 补写恢复文件失败：${name}（${toError(error).message}）；下次启动再试`,
      )
    }
  }
  return { restored, failed }
}