/**
 * 外部数据的字符串收窄（host 与浏览器半边共用）。
 *
 * 为什么需要它：报表要读三类外部数据——磁盘上的价格覆盖文件、python 侧 SQLite 行、
 * HTTP 响应体。它们的运行时类型由数据决定，不由类型声明决定；直接用 `String(value)`
 * 会把 `{}` 变成 `[object Object]` 静默写进报表（既不报错也不可用）。
 *
 * @module dsh-szg-token-report/text
 */

/**
 * 取字符串值：只认真正的字符串，数字与布尔按字面量转，其余（对象 / 数组 / null / undefined）给兜底。
 * @param value - 原始值。
 * @param fallback - 非标量时的兜底。
 * @returns 可安全用于展示与比较的字符串。
 */
export function stringOf(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : fallback
  if (typeof value === 'boolean') return String(value)
  return fallback
}

/**
 * 取人类可读的错误文本。
 * @param error - 任意抛出物。
 * @returns 错误消息；非 Error / 非字符串时给一个稳定的占位串。
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown-error'
}

/**
 * 读一个非负整数（外部数据可能给字符串或浮点）。
 * @param value - 原始值。
 * @returns 整数；无法解读时为 0。
 */
export function countOf(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(stringOf(value, ''))
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0
}
