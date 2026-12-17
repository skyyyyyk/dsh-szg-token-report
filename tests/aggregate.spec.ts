/**
 * 聚合契约测试：逐行计价 + 多维桶的正确性（含 szg 侧踩过的口径坑）。
 *
 * @module dsh-szg-token-report/tests/aggregate
 */

import { describe, expect, it } from 'vitest'
import { aggregate } from '../src/aggregate.ts'
import { PriceBook, parseLocalStamp } from '../src/pricing.ts'
import type { UsageRow } from '../src/pricing-types.ts'

const book = new PriceBook('Z:/__no_such_dsh_home__')

/**
 * 构造一行用量。
 *
 * ★ `ts` 必须最后展开成解析后的毫秒数：写成「先解析、后 `...overrides`」会把解析结果
 * 再覆盖回字符串，于是所有行都落到「按当前版本计价」的分支——测试全绿而口径全错。
 * （这正是本轮实测踩到的：字符串 ts 参与 `>=` 比较恒为 false，窗口过滤与峰谷一起失效。）
 * @param overrides - 字段覆盖；`ts` 传人类可读的本地时间串。
 * @returns 用量行。
 */
function row(overrides: Omit<Partial<UsageRow>, 'ts'> & { ts: string }): UsageRow {
  const { ts, ...rest } = overrides
  return {
    origin: 'llm',
    source: 'llm',
    sessionId: 's1',
    seq: 1,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    units: 0,
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 1_000_000,
    ...rest,
    ts: parseLocalStamp(ts),
  }
}

/** 固定「现在」= 2026-09-12 20:00（周六，非高峰）。 */
const NOW = parseLocalStamp('2026-09-12 20:00:00')

/** 空索引元信息（聚合只透传）。 */
const INDEX = {
  sessionsRoot: 'X:/sessions',
  logs: 0,
  events: 0,
  rows: 0,
  badLines: 0,
  tookMs: 0,
  scannedAt: NOW,
  generatedAt: NOW,
  cached: false,
  failed: [],
}

/** 价格元信息。 */
const PRICING = { path: 'X:/pricing.overrides.json', updatedAt: null, entries: 0, builtinEntries: 107 }

/** 跑一次聚合。 */
function run(rows: UsageRow[], range: 'today' | '7d' | '30d' | 'all' = 'today') {
  return aggregate(rows, book, { now: NOW, range, days: 30, weeks: 12, sessionTop: 20, index: INDEX, pricing: PRICING })
}

describe('逐行计价与峰谷', () => {
  it('混合历史价 + 峰谷：V1 周一高峰 1.0 + V2 周三高峰 3.0 + V2 周六低谷 1.5 = 5.5', () => {
    const rows = [
      // V1（2026-08-17 前）：无峰谷，输入 1M × 1.0 = 1.0
      row({ ts: '2026-08-10 10:00:00', inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 }),
      // V2 工作日 10:00（周二，高峰）：1M × 1.5 × 2 = 3.0
      row({ ts: '2026-09-01 10:00:00', inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 }),
      // V2 周六 10:00（低谷）：1M × 1.5 = 1.5
      row({ ts: '2026-09-05 10:00:00', inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 }),
    ]
    const result = run(rows, 'all')
    expect(result.totals.cost).toBeCloseTo(5.5, 6)
    expect(result.totals.calls).toBe(3)
  })

  it('缓存节省按差额累计，命中率按「命中/(命中+未命中)」', () => {
    const rows = [
      row({ ts: '2026-09-12 09:00:00', inputTokens: 1_000_000, cacheReadTokens: 3_000_000, totalTokens: 4_000_000 }),
    ]
    const result = run(rows, 'today')
    // 命中 3M × 0.02 + 未命中 1M × 1.0 = 1.06
    expect(result.totals.cost).toBeCloseTo(1.06, 6)
    // 命中 3M × (1.0 − 0.02) = 2.94
    expect(result.totals.saved).toBeCloseTo(2.94, 6)
    expect(result.totals.hitRate).toBeCloseTo(75, 6)
  })
})

describe('多维分桶', () => {
  const rows = [
    row({ ts: '2026-09-12 09:00:00', seq: 1, sessionId: 'sa', totalTokens: 1_000_000 }),
    row({ ts: '2026-09-12 11:00:00', seq: 2, sessionId: 'sa', model: 'kimi-k3', provider: 'moonshotai-cn', totalTokens: 2_000_000 }),
    row({ ts: '2026-09-11 10:00:00', seq: 3, sessionId: 'sb', totalTokens: 3_000_000 }),
    row({ ts: '2026-09-10 10:00:00', seq: 4, sessionId: 'sc', totalTokens: 4_000_000 }),
  ]

  it('窗口过滤：today 只含当天，7d 含近七天', () => {
    const today = run(rows, 'today')
    const week = run(rows, '7d')
    expect(today.totals.calls).toBe(4)
    expect(today.window.calls).toBe(2)
    expect(week.window.calls).toBe(4)
    // 模型/通道/会话维度跟随窗口。
    expect(today.models.map(model => model.model).sort()).toEqual(['deepseek-flash', 'kimi-k3'])
    expect(today.sessions.map(session => session.sessionId).sort()).toEqual(['sa'])
  })

  it('按天升序、按模型降序、按会话降序', () => {
    const result = run(rows, '30d')
    expect(result.days.map(day => day.date)).toEqual(['2026-09-10', '2026-09-11', '2026-09-12'])
    expect(result.days[2]?.calls).toBe(2)
    expect(result.models[0]?.model).toBe('kimi-k3')
    // 会话按 token 降序：sc 4M > sa 3M（两行）> sb 3M（一行）。
    expect(result.sessions.map(session => session.sessionId)).toEqual(['sc', 'sa', 'sb'])
  })

  it('今日 / 昨日 / 本月口径互相独立', () => {
    const result = run(rows, 'all')
    expect(result.today.calls).toBe(2)
    expect(result.yesterday.calls).toBe(1)
    expect(result.month.calls).toBe(4)
    expect(result.totals.calls).toBe(4)
  })

  it('通道维度带计费方式与未登记计数', () => {
    const withUnknown = [...rows, row({
      ts: '2026-09-12 12:00:00',
      seq: 9,
      sessionId: 'sd',
      provider: 'openrouter',
      model: 'unknown-thing',
      totalTokens: 500,
    })]
    const result = run(withUnknown, 'today')
    const openrouter = result.providers.find(provider => provider.provider === 'openrouter')
    expect(openrouter?.unpricedCalls).toBe(1)
    expect(result.unpriced).toHaveLength(1)
    expect(result.unpriced[0]?.model).toBe('unknown-thing')
    expect(result.unpriced[0]?.suggestion).toContain('openrouter::unknown-thing')
  })

  it('订阅通道成本为 0 但价值非 0，且按价值排序', () => {
    const result = run([
      row({ ts: '2026-09-12 09:00:00', provider: 'commandcode', model: 'deepseek-flash', inputTokens: 1_000_000, totalTokens: 1_000_000 }),
      row({ ts: '2026-09-12 10:00:00', provider: 'deepseek-official', model: 'deepseek-flash', inputTokens: 100_000, totalTokens: 100_000 }),
    ], 'today')
    const subscription = result.models.find(model => model.provider === 'commandcode')
    expect(subscription?.cost).toBe(0)
    expect((subscription?.listCost ?? 0) > 0).toBe(true)
    // 订阅通道价值 1.0 > 按量通道 0.1 → 排第一（否则「包月随便用」的通道会被忽略）。
    expect(result.models[0]?.provider).toBe('commandcode')
    // 实际支出只含按量通道的 10 万 token：0.1 元。
    expect(result.totals.cost).toBeCloseTo(0.1, 6)
  })

  it('工具类来源单列（origin=tool 不计入模型面）', () => {
    const result = run([
      row({ ts: '2026-09-12 09:00:00' }),
      row({
        ts: '2026-09-12 09:30:00',
        origin: 'tool',
        source: 'vision',
        sessionId: '',
        seq: 0,
        model: 'glm-4.6v',
        provider: '',
        totalTokens: 1717,
      }),
    ], 'today')
    const vision = result.sources.find(source => source.source === 'vision')
    expect(vision?.calls).toBe(1)
    expect(result.sources.find(source => source.source === 'llm')?.calls).toBe(1)
  })

  it('24 小时桶恒为 24 项且带 hour 字段', () => {
    const result = run(rows, 'today')
    expect(result.hours).toHaveLength(24)
    expect(result.hours[9]?.hour).toBe(9)
  })
})
