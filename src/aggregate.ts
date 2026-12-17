/**
 * 聚合：把用量行折成报表的每个维度。
 *
 * 口径（与 szg `token_report()` 对齐并明确化）：
 *  - `totals` / `month` / `today` / `yesterday` 固定口径，不随窗口变化；
 *  - `models` / `providers` / `sessions` / `sources` / `unpriced` / `hours` 跟随窗口
 *    （切到「今日」就看今日花在哪，这是看报表时最常用的动作）；
 *  - `days` 固定近 30 天、`weeks` 固定近 12 周：趋势图需要连续时间轴，
 *    窗口只影响其余维度的取数范围。
 *
 * 一次聚合内价格表是钉住的快照（{@link PriceBook.snapshot}），因此不会出现
 * 「前半段旧价、后半段新价」的混合报表。
 *
 * @module dsh-szg-token-report/aggregate
 */

import { isPeakTime } from './pricing.ts'
import type { PriceBook } from './pricing.ts'
import type { CostBreakdown, ResolvedPrice, UsageRow } from './pricing-types.ts'
import type {
  DayBucket,
  HourBucket,
  IndexMeta,
  ModelBucket,
  PricingMeta,
  ProviderBucket,
  ReportRange,
  SessionBucket,
  SourceBucket,
  UnpricedRow,
  UsageBucket,
  WeekBucket,
} from './protocol.ts'

/** 聚合参数。 */
export interface AggregateOptions {
  /** 当前时间（epoch 毫秒）——注入以便测试。 */
  now: number
  /** 时间窗口。 */
  range: ReportRange
  /** 日趋势保留天数（默认 30）。 */
  days: number
  /** 周趋势保留周数（默认 12）。 */
  weeks: number
  /** 会话榜条数（默认 20）。 */
  sessionTop: number
  /** 报表的宿主元信息（原样透传）。 */
  pricing: PricingMeta
  index: IndexMeta
}

/** 一行「已计价」的用量。 */
interface PricedRow {
  row: UsageRow
  resolved: ResolvedPrice
  cost: CostBreakdown
  /** 缓存节省（元）。 */
  saved: number
}

/** 聚合结果（不含元信息）。 */
export interface AggregateResult {
  totals: UsageBucket
  today: UsageBucket
  yesterday: UsageBucket
  month: UsageBucket
  window: UsageBucket
  models: ModelBucket[]
  providers: ProviderBucket[]
  days: DayBucket[]
  hours: HourBucket[]
  weeks: WeekBucket[]
  sessions: SessionBucket[]
  sources: SourceBucket[]
  unpriced: UnpricedRow[]
}

/** 工具类来源的展示名。 */
const SOURCE_LABELS: Record<string, string> = {
  llm: '主对话',
  llm_call: '其它模型调用',
  vision: '视觉识别',
  search: '联网搜索',
  image_gen: '生图',
  video_gen: '生视频',
  embedding: '向量嵌入',
  novel: '小说引擎',
  storyboard: '分镜',
}

/**
 * 来源标签 → 展示名。
 * @param source - 原始标签。
 * @returns 展示名（未收录则原样）。
 */
function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? (source.length > 0 ? source : '未标注')
}

/** 空桶。 */
function emptyBucket(): UsageBucket {
  return {
    calls: 0,
    input: 0,
    output: 0,
    cacheHit: 0,
    cacheMiss: 0,
    total: 0,
    hitRate: null,
    cost: 0,
    listCost: 0,
    saved: 0,
    peakTokens: 0,
  }
}

/**
 * 收尾：补出派生字段（命中率）。
 * @param bucket - 待收尾的桶。
 * @returns 同一个桶（保留调用方的具体类型）。
 */
function finalize<T extends UsageBucket>(bucket: T): T {
  const denom = bucket.cacheHit + bucket.cacheMiss
  bucket.hitRate = denom > 0 ? Math.round((bucket.cacheHit / denom) * 1000) / 10 : null
  return bucket
}

/** 本地日期键 `YYYY-MM-DD`。 */
function dayKey(ts: number): string {
  const at = new Date(ts)
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${at.getFullYear()}-${month}-${day}`
}

/** 该时间戳所在周的周一日期键。 */
function weekKey(ts: number): string {
  const at = new Date(ts)
  const weekday = (at.getDay() + 6) % 7
  at.setDate(at.getDate() - weekday)
  at.setHours(0, 0, 0, 0)
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${at.getFullYear()}-${month}-${day}`
}

/** 本地当天零点。 */
function startOfDay(ts: number): number {
  const at = new Date(ts)
  at.setHours(0, 0, 0, 0)
  return at.getTime()
}

/** 本地当月一号零点。 */
function startOfMonth(ts: number): number {
  const at = new Date(ts)
  at.setDate(1)
  at.setHours(0, 0, 0, 0)
  return at.getTime()
}

/**
 * 窗口起点（epoch 毫秒）。
 * @param range - 窗口口径。
 * @param now - 当前时间。
 * @returns 起点；`all` 返回 0。
 */
function windowStart(range: ReportRange, now: number): number {
  switch (range) {
    case 'today': return startOfDay(now)
    case '7d': return startOfDay(now) - 6 * 86_400_000
    case '30d': return startOfDay(now) - 29 * 86_400_000
    case 'all': return 0
  }
}

/**
 * 价格文本（供报表「单价」列展示）。
 * @param resolved - 价格来源。
 * @returns 人类可读单价；未登记时为 `—`。
 */
function priceText(resolved: ResolvedPrice): string {
  const entry = resolved.entry
  if (entry === undefined) return '—'
  if (entry.per_call !== undefined) return `${entry.per_call} 元/次`
  if (entry.per_unit !== undefined) return `${entry.per_unit} 元/${entry.unit_kind ?? '单元'}`
  const parts = [
    `命中 ${entry.in_hit ?? '—'}`,
    `未命中 ${entry.in_miss ?? '—'}`,
    `输出 ${entry.out ?? '—'}`,
  ]
  const peak = entry.peak_mult !== undefined && entry.peak_mult > 1 ? ` ⚡峰×${entry.peak_mult}` : ''
  return `${parts.join(' / ')}${peak}`
}

/**
 * 把一行用量计价（含缓存节省与高峰 token）。
 * @param row - 用量行。
 * @param book - 价格簿。
 * @param table - 钉住的价格表快照。
 * @param memo - 计价 memo（同一聚合内复用）。
 * @returns 计价后的行。
 */
function priceRow(
  row: UsageRow,
  book: PriceBook,
  table: ReturnType<PriceBook['snapshot']>,
  memo: Map<string, ResolvedPrice>,
): PricedRow {
  const version = row.ts >= 0 ? book.resolve(table, row.provider, row.model, row.ts).version : 2
  const routeFlag = row.ts >= 0 && row.model.includes('deepseek-v4-pro') && version === 2 ? 1 : 0
  const memoKey = `${row.provider}\u0000${row.model}\u0000${version}\u0000${routeFlag}`
  let resolved = memo.get(memoKey)
  if (resolved === undefined) {
    resolved = book.resolve(table, row.provider, row.model, row.ts)
    memo.set(memoKey, resolved)
  }
  const cost = book.compute(
    resolved,
    row.units > 0 && resolved.entry?.per_unit !== undefined ? undefined : {
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
    },
    row.units,
    1,
    row.ts,
  )
  // 缓存节省：命中 token 若按未命中价计费的差额（订阅通道同样计入，属价值口径）。
  let saved = 0
  const entry = resolved.entry
  if (entry !== undefined && row.cacheReadTokens > 0 && entry.in_miss !== undefined) {
    const factor = cost.peak && entry.peak_mult !== undefined ? entry.peak_mult : 1
    const delta = Math.max((entry.in_miss ?? 0) - (entry.in_hit ?? 0), 0)
    saved = (row.cacheReadTokens / 1e6) * delta * factor
  }
  return {
    row,
    resolved,
    cost,
    saved,
  }
}

/**
 * 把一行计入桶。
 * @param bucket - 目标桶。
 * @param priced - 已计价的用量行。
 */
function addToBucket(bucket: UsageBucket, priced: PricedRow): void {
  const { row, cost, saved } = priced
  bucket.calls += 1
  bucket.input += row.inputTokens
  bucket.output += row.outputTokens
  bucket.cacheHit += row.cacheReadTokens
  bucket.cacheMiss += row.inputTokens + row.cacheWriteTokens
  bucket.total += row.totalTokens
  bucket.cost += cost.cost ?? 0
  bucket.listCost += cost.listCost ?? 0
  bucket.saved += saved
  if (isPeakTime(row.ts)) bucket.peakTokens += row.totalTokens
}

/**
 * 主聚合：把用量行折成完整报表维度。
 * @param rows - 用量行（会话日志 + 工具桥）。
 * @param book - 价格簿。
 * @param options - 聚合参数。
 * @returns 各维度聚合结果。
 */
export function aggregate(
  rows: readonly UsageRow[],
  book: PriceBook,
  options: AggregateOptions,
): AggregateResult {
  const table = book.snapshot()
  const memo = new Map<string, ResolvedPrice>()
  const priced: PricedRow[] = rows.map(row => priceRow(row, book, table, memo))

  const totals = emptyBucket()
  const today = emptyBucket()
  const yesterday = emptyBucket()
  const month = emptyBucket()
  const window = emptyBucket()
  const modelMap = new Map<string, ModelBucket>()
  const providerMap = new Map<string, ProviderBucket>()
  const dayMap = new Map<string, DayBucket>()
  const hourMap = new Map<number, HourBucket>()
  const weekMap = new Map<string, WeekBucket>()
  const sessionMap = new Map<string, SessionBucket>()
  const sourceMap = new Map<string, SourceBucket>()
  const unpricedMap = new Map<string, UnpricedRow>()

  const todayStart = startOfDay(options.now)
  const yesterdayStart = todayStart - 86_400_000
  const monthStart = startOfMonth(options.now)
  const winStart = windowStart(options.range, options.now)
  const dayFloor = dayKey(todayStart - (options.days - 1) * 86_400_000)
  const weekFloor = weekKey(todayStart - (options.weeks - 1) * 7 * 86_400_000)

  for (let hour = 0; hour < 24; hour += 1) hourMap.set(hour, { ...emptyBucket(), hour })

  for (const entry of priced) {
    const { row, resolved, cost } = entry
    addToBucket(totals, entry)
    if (row.ts >= todayStart) addToBucket(today, entry)
    else if (row.ts >= yesterdayStart) addToBucket(yesterday, entry)
    if (row.ts >= monthStart) addToBucket(month, entry)
    if (row.ts >= winStart) addToBucket(window, entry)

    // 工具类来源（视觉 / 搜索 / 生图 / 生视频）单独成维度；LLM 行也计入来源表以便全貌可见。
    const sourceKey = row.origin === 'tool' ? row.source : 'llm'
    let source = sourceMap.get(sourceKey)
    if (source === undefined) {
      source = {
        source: sourceKey,
        label: sourceLabel(sourceKey),
        calls: 0,
        units: 0,
        unitKind: resolved.entry?.unit_kind ?? '',
        cost: 0,
        listCost: 0,
      }
      sourceMap.set(sourceKey, source)
    }
    source.calls += 1
    source.units += row.units
    source.cost += cost.cost ?? 0
    source.listCost += cost.listCost ?? 0
    if (source.unitKind.length === 0 && resolved.entry?.unit_kind !== undefined) {
      source.unitKind = resolved.entry.unit_kind
    }

    if (row.ts >= winStart) {
      const modelKey = `${row.provider}\u0000${row.model}`
      let model = modelMap.get(modelKey)
      if (model === undefined) {
        model = {
          ...emptyBucket(),
          provider: row.provider,
          providerLabel: resolved.billing.label,
          model: row.model,
          billingMode: cost.billingMode,
          priceText: priceText(resolved),
          ...(resolved.note === undefined && cost.note === undefined
            ? {}
            : { note: resolved.note ?? cost.note }),
        }
        modelMap.set(modelKey, model)
      }
      addToBucket(model, entry)
      if (model.note === undefined && resolved.note !== undefined) model.note = resolved.note

      let provider = providerMap.get(row.provider)
      if (provider === undefined) {
        provider = {
          ...emptyBucket(),
          provider: row.provider,
          providerLabel: resolved.billing.label,
          billingMode: resolved.billingMode,
          unpricedCalls: 0,
        }
        providerMap.set(row.provider, provider)
      }
      addToBucket(provider, entry)
      if (cost.billingMode === 'unpriced') provider.unpricedCalls += 1
      // 一个通道里只要出现未登记报价的模型，通道口径按「按量」显示更保守（不掩盖真实支出）。
      if (provider.billingMode === 'subscription' && cost.billingMode === 'metered') {
        provider.billingMode = 'metered'
      }

      const hour = new Date(row.ts).getHours()
      const hourBucket = hourMap.get(hour)
      if (hourBucket !== undefined) addToBucket(hourBucket, entry)

      const session = row.sessionId.length > 0 ? row.sessionId : '（工具调用）'
      let sessionBucket = sessionMap.get(session)
      if (sessionBucket === undefined) {
        sessionBucket = {
          ...emptyBucket(),
          sessionId: session,
          firstTs: row.ts,
          lastTs: row.ts,
          providers: [],
        }
        sessionMap.set(session, sessionBucket)
      }
      addToBucket(sessionBucket, entry)
      sessionBucket.firstTs = Math.min(sessionBucket.firstTs, row.ts)
      sessionBucket.lastTs = Math.max(sessionBucket.lastTs, row.ts)
      if (!sessionBucket.providers.includes(row.provider)) sessionBucket.providers.push(row.provider)

      if (cost.billingMode === 'unpriced') {
        const key = `${row.provider}\u0000${row.model}`
        let unpriced = unpricedMap.get(key)
        if (unpriced === undefined) {
          unpriced = {
            provider: row.provider,
            providerLabel: resolved.billing.label,
            model: row.model,
            calls: 0,
            tokens: 0,
            suggestion: `"${row.provider}::${row.model}": { "in_hit": 0, "in_miss": 0, "out": 0 }`,
          }
          unpricedMap.set(key, unpriced)
        }
        unpriced.calls += 1
        unpriced.tokens += row.totalTokens
      }
    }

    const dKey = dayKey(row.ts)
    if (dKey >= dayFloor) {
      let day = dayMap.get(dKey)
      if (day === undefined) {
        day = { ...emptyBucket(), date: dKey }
        dayMap.set(dKey, day)
      }
      addToBucket(day, entry)
    }
    const wKey = weekKey(row.ts)
    if (wKey >= weekFloor) {
      let week = weekMap.get(wKey)
      if (week === undefined) {
        week = { ...emptyBucket(), week: wKey }
        weekMap.set(wKey, week)
      }
      addToBucket(week, entry)
    }
  }

  const byCostThenTokens = (left: UsageBucket, right: UsageBucket): number =>
    (right.listCost - left.listCost) || (right.total - left.total)

  return {
    totals: finalize(totals),
    today: finalize(today),
    yesterday: finalize(yesterday),
    month: finalize(month),
    window: finalize(window),
    models: [...modelMap.values()].map(finalize).sort(byCostThenTokens),
    providers: [...providerMap.values()].map(finalize).sort(byCostThenTokens),
    days: [...dayMap.values()].map(finalize).sort((left, right) => left.date.localeCompare(right.date)),
    hours: [...hourMap.values()].map(finalize).sort((left, right) => left.hour - right.hour),
    weeks: [...weekMap.values()].map(finalize).sort((left, right) => left.week.localeCompare(right.week)),
    sessions: [...sessionMap.values()]
      .map(finalize)
      .sort((left, right) => (right.total - left.total) || (right.cost - left.cost))
      .slice(0, options.sessionTop),
    sources: [...sourceMap.values()].sort((left, right) => (right.listCost - left.listCost) || (right.calls - left.calls)),
    unpriced: [...unpricedMap.values()].sort((left, right) => (right.tokens - left.tokens) || (right.calls - left.calls)),
  }
}
