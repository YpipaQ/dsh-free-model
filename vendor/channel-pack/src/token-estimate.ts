/**
 * 输入 token 的保守估算（CJK 加权，取自 gitee `token-estimate.ts` 口径）。
 *
 * 口径：CJK / 全角 / 假名 / 韩文 / emoji 等宽字符按 1 token/字，其余按 4 字符/token。
 * 用途是分档判断（如「是否已越过实测 ~128k 窗口」），不是精确 tokenizer。
 */

const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/
const WIDE_CODE_POINT = /[\u{1f000}-\u{1faff}\u{20000}-\u{3ffff}]/u

/** 把一段文本按码点加权折成 token 数（CJK/宽字符 1、其余 4 字符/token）。 */
export function tokensOfText(text: string): number {
  if (text.length === 0) return 0
  let wide = 0
  let codePoints = 0
  for (const ch of text) {
    codePoints += 1
    if (CJK.test(ch) || WIDE_CODE_POINT.test(ch)) wide += 1
  }
  return Math.ceil(wide + (codePoints - wide) / 4)
}
