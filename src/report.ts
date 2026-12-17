/**
 * 报表编排：索引 → 计价 → 聚合 → 协议响应。
 *
 * @module dsh-szg-token-report/report
 */

import { aggregate } from './aggregate.ts'
import { DEFAULT_PRICING } from './pricing-data.ts'
import { PriceBook } from './pricing.ts'
import type { IndexSnapshot, UsageIndexer } from './index-store.ts'
import type { ReportData, ReportQuery, ReportRange } from './protocol.ts'
import { normalizeRange } from './protocol.ts'

/** 报表服务参数。 */
export interface ReportOptions {
  /** 日趋势保留天数。 */
  days: number
  /** 周趋势保留周数。 */
  weeks: number
  /** 会话榜条数。 */
  sessionTop: number
}

/** 报表服务：把索引器与价格簿组合成一份可渲染的报表。 */
export class ReportService {
  private readonly indexer: UsageIndexer

  private readonly book: PriceBook

  private readonly options: ReportOptions

  /**
   * @param indexer - 用量索引器。
   * @param book - 价格簿。
   * @param options - 报表口径参数。
   */
  constructor(
    indexer: UsageIndexer,
    book: PriceBook,
    options: ReportOptions,
  ) {
    this.indexer = indexer
    this.book = book
    this.options = options
  }

  /**
   * 生成报表。
   * @param query - 请求参数（窗口与是否强制刷新）。
   * @returns 完整报表数据。
   */
  async report(query: ReportQuery = {}): Promise<ReportData> {
    const range: ReportRange = normalizeRange(query.range)
    const snapshot: IndexSnapshot = await this.indexer.snapshot({ force: query.refresh === true })
    const overrides = this.book.overrides()
    const result = aggregate(snapshot.rows, this.book, {
      now: Date.now(),
      range,
      days: this.options.days,
      weeks: this.options.weeks,
      sessionTop: this.options.sessionTop,
      pricing: {
        path: overrides.path,
        updatedAt: overrides.updatedAt,
        entries: overrides.entries,
        builtinEntries: Object.keys(DEFAULT_PRICING).length,
      },
      index: snapshot.meta,
    })
    return {
      version: 1,
      range,
      totals: result.totals,
      today: result.today,
      yesterday: result.yesterday,
      month: result.month,
      window: result.window,
      models: result.models,
      providers: result.providers,
      days: result.days,
      hours: result.hours,
      weeks: result.weeks,
      sessions: result.sessions,
      sources: result.sources,
      unpriced: result.unpriced,
      pricing: {
        path: overrides.path,
        updatedAt: overrides.updatedAt,
        entries: overrides.entries,
        builtinEntries: Object.keys(DEFAULT_PRICING).length,
      },
      index: snapshot.meta,
    }
  }

  /** 当前索引器（价格同步等旁路能力需要访问用量行）。 */
  get usageIndexer(): UsageIndexer {
    return this.indexer
  }

  /** 当前价格簿。 */
  get priceBook(): PriceBook {
    return this.book
  }
}
