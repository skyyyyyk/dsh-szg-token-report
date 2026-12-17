/**
 * 计价契约测试 —— 迁移正确性的第一道验收。
 *
 * 断言取自 szg 侧 `test_token_stats_v2/v3/v4.py` 的既有结论（见规格文档 §9.4），
 * 逐条对照，确保 TS 重写没有在迁移中悄悄改变金额口径。
 *
 * ★ 一处刻意的语义差异（测试里显式标注）：szg 的 `_cost_for(..., peak=False)` 默认按空闲价，
 * 峰谷由聚合层的 SQL 拆列决定；本实现按**每行事件时刻**判定峰谷。两者在聚合结果上等价，
 * 但单点调用时 szg 需要显式传 peak，这里不需要。因此「V2 周三 10:00」在本实现是高峰价 12.0，
 * 而 szg 的等价断言（不传 peak）是空闲价 6.0——两条都写在下面，差异有据可查。
 *
 * @module dsh-szg-token-report/tests/pricing
 */

import { describe, expect, it } from 'vitest'
import { PriceBook, canonicalModel, isPeakTime, parseLocalStamp, priceVersion } from '../src/pricing.ts'

/** 价格簿指向一个不存在的 home：只读出厂表，不受本机覆盖文件影响。 */
const book = new PriceBook('Z:/__no_such_dsh_home__')
const table = book.snapshot()

/** 一次调用的成本（元）。 */
function cost(
  model: string,
  ts: string,
  input: number,
  output: number,
  cacheRead = 0,
  provider = 'deepseek-official',
): number | null {
  const at = parseLocalStamp(ts)
  const resolved = book.resolve(table, provider, model, at)
  const breakdown = book.compute(
    resolved,
    { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0 },
    0,
    1,
    at,
  )
  return breakdown.cost
}

describe('价格版本与峰谷判定', () => {
  it('按记录时间分段：V1 固定价 / V2 峰谷价 / V3 降价后现行价', () => {
    expect(priceVersion(parseLocalStamp('2026-08-10 10:00:00'))).toBe(0)
    expect(priceVersion(parseLocalStamp('2026-09-01 10:00:00'))).toBe(1)
    expect(priceVersion(parseLocalStamp('2026-09-11 10:00:00'))).toBe(2)
  })

  it('峰谷边界与 szg 的 _is_peak 六项断言一致', () => {
    // 工作日（周一~周五）9:00-12:00 / 14:00-18:00 为高峰；周末全天低谷。
    expect(isPeakTime(parseLocalStamp('2026-08-17 09:00:00'))).toBe(true)
    expect(isPeakTime(parseLocalStamp('2026-08-17 12:00:00'))).toBe(false)
    expect(isPeakTime(parseLocalStamp('2026-08-21 17:59:00'))).toBe(true)
    expect(isPeakTime(parseLocalStamp('2026-08-22 11:00:00'))).toBe(false)
    expect(isPeakTime(parseLocalStamp('2026-08-23 14:30:00'))).toBe(false)
    expect(isPeakTime(parseLocalStamp('2026-08-18 02:00:00'))).toBe(false)
  })

  it('计费实体归一：旧名与内测名归到同一实体', () => {
    expect(canonicalModel('deepseek-v4-flash-vision-exp')).toBe('deepseek-flash')
    expect(canonicalModel('deepseek-v4.1-flash')).toBe('deepseek-flash')
    expect(canonicalModel('glm-5.3')).toBe('glm-5.3')
  })
})

describe('金额口径（与 szg 等价）', () => {
  it('现行价 · 空闲段：1M 输入 + 1M 输出 = 5.0 元', () => {
    // 2026-09-12 是周六 → 全天低谷；deepseek-flash 未命中 1.0 + 输出 4.0。
    expect(cost('deepseek-v4-flash', '2026-09-12 10:00:00', 1e6, 1e6)).toBeCloseTo(5.0, 6)
  })

  it('现行价 · 命中与未命中分列：命中 1M + 未命中 1M + 输出 1M = 5.02 元', () => {
    expect(cost('deepseek-v4-flash', '2026-09-12 10:00:00', 1e6, 1e6, 1e6)).toBeCloseTo(5.02, 6)
  })

  it('V1 固定价（2026-08-10）：输入 1.0 + 输出 2.0 = 3.0 元，且不带峰谷倍率', () => {
    expect(cost('deepseek-v4-flash', '2026-08-10 10:00:00', 1e6, 1e6)).toBeCloseTo(3.0, 6)
    const resolved = book.resolve(table, 'deepseek-official', 'deepseek-v4-flash', parseLocalStamp('2026-08-10 10:00:00'))
    expect(resolved.version).toBe(0)
    expect(resolved.entry?.peak_mult).toBeUndefined()
  })

  it('V2 峰谷价：空闲段 6.0 元，工作日高峰段 12.0 元（本实现按时刻判定）', () => {
    // 2026-09-05 是周六 → 空闲：1.5 + 4.5 = 6.0（与 szg 不传 peak 的断言一致）。
    expect(cost('deepseek-v4-flash', '2026-09-05 10:00:00', 1e6, 1e6)).toBeCloseTo(6.0, 6)
    // 2026-09-01 是周二 10:00 → 高峰：(1.5 + 4.5) × 2 = 12.0。
    expect(cost('deepseek-v4-flash', '2026-09-01 10:00:00', 1e6, 1e6)).toBeCloseTo(12.0, 6)
  })

  it('跨供应商模型：kimi-k3 输入 20 + 输出 100 = 120 元', () => {
    expect(cost('kimi-k3', '2026-09-12 10:00:00', 1e6, 1e6, 0, 'moonshotai-cn')).toBeCloseTo(120.0, 6)
  })

  it('未登记模型返回 null（报表显示 — 并进入未计价预警）', () => {
    expect(cost('totally-unknown-model', '2026-09-12 10:00:00', 1e6, 1e6, 0, 'openrouter')).toBeNull()
  })

  it('pro→Flash 路由：2026-09-14 12:00 起按 Flash 价计费', () => {
    const before = book.resolve(table, 'deepseek-official', 'deepseek-v4-pro', parseLocalStamp('2026-09-13 10:00:00'))
    const after = book.resolve(table, 'deepseek-official', 'deepseek-v4-pro', parseLocalStamp('2026-09-14 12:30:00'))
    expect(before.entry?.in_miss).toBe(4.5)
    expect(after.entry?.in_miss).toBe(1)
    expect(after.note).toContain('Flash')
  })
})

describe('通道维度（dsh 侧新增能力）', () => {
  it('订阅通道：实际支出记 0，标价价值照算', () => {
    const at = parseLocalStamp('2026-09-12 10:00:00')
    const resolved = book.resolve(table, 'commandcode', 'deepseek-flash', at)
    const breakdown = book.compute(
      resolved,
      { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 0, cacheWriteTokens: 0 },
      0,
      1,
      at,
    )
    expect(breakdown.billingMode).toBe('subscription')
    expect(breakdown.cost).toBe(0)
    expect(breakdown.listCost).toBeCloseTo(5.0, 6)
    expect(resolved.billing.label).toContain('Command Code')
  })

  it('通道专属价压过通用价，缺失时按去前缀的同类标价估算', () => {
    const at = parseLocalStamp('2026-09-12 10:00:00')
    // OpenRouter 的 z-ai/glm-5.3-flash 有独立条目（USD 折算价 0.54）。
    const openrouter = book.resolve(table, 'openrouter', 'z-ai/glm-5.3-flash', at)
    expect(openrouter.entry?.in_miss).toBeCloseTo(0.54, 6)
    // commandcode 的 deepseek/deepseek-v4.1-flash 没有专属条目 → 归一到 deepseek-flash 标价并标注口径。
    const estimated = book.resolve(table, 'commandcode', 'deepseek/deepseek-v4.1-flash', at)
    expect(estimated.entry?.in_miss).toBe(1)
    expect(estimated.note ?? '').toContain('标价估算')
  })

  it('按次计费与按单元计费各走各的分支', () => {
    const at = parseLocalStamp('2026-09-12 10:00:00')
    const search = book.compute(book.resolve(table, 'zhipu', 'zhipu-search-quark', at), undefined, 0, 3, at)
    expect(search.kind).toBe('per_call')
    expect(search.cost).toBeCloseTo(0.15, 6)
    const image = book.compute(book.resolve(table, 'ark-api', 'doubao-seedream-5-0-pro-260628', at), undefined, 4, 1, at)
    expect(image.kind).toBe('per_unit')
    expect(image.cost).toBeCloseTo(1.2, 6)
  })

  it('缓存命中按命中价计费（节省额在聚合层按差额累计）', () => {
    const at = parseLocalStamp('2026-09-12 10:00:00')
    const resolved = book.resolve(table, 'deepseek-official', 'deepseek-flash', at)
    // 命中 1M、未命中 0、输出 0：支出 = 1M × 0.02 = 0.02（而非按未命中计的 1.0）。
    const breakdown = book.compute(
      resolved,
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1e6, cacheWriteTokens: 0 },
      0,
      1,
      at,
    )
    expect(breakdown.cost).toBeCloseTo(0.02, 6)
    expect(resolved.entry?.in_hit).toBeLessThan(resolved.entry?.in_miss ?? 0)
  })
})

describe('覆盖层优先级', () => {
  it('人工覆盖压过出厂表（含把订阅模型改成按 0 计）', () => {
    const at = parseLocalStamp('2026-09-12 10:00:00')
    const merged = { ...table, 'deepseek-official::deepseek-flash': { in_miss: 0, out: 0, in_hit: 0, currency: 'CNY' } }
    const resolved = book.resolve(merged, 'deepseek-official', 'deepseek-flash', at)
    expect(resolved.entry?.in_miss).toBe(0)
  })
})
