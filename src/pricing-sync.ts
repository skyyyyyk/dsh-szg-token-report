/**
 * 价格自动同步：给「使用中但未登记价格」的模型补价。
 *
 * 为什么需要它：报表里出现「未登记 → 金额显示 —」时，用户要的是**自动补上**，
 * 而不是自己去翻官方定价页（szg 侧这条产品要求由用户明确下过）。
 *
 * 数据源与口径：
 *  - 主源 **OpenRouter `/api/v1/models`**：公开 JSON、包含大量模型的输入/输出/缓存价
 *    （美元 / token）。抓回的清单落盘缓存，网络不可用时用上一次的缓存继续补价，
 *    因此这个功能在离线环境也不会变成硬失败。
 *  - 折算：美元单价 × 10⁶ × 汇率（默认 7.2，与 szg 价格表同口径）→ 元 / 百万 token。
 *  - 只补「当前未登记」的组合；已有价格（包括人工写入的 0）**永不覆盖**——
 *    人工判断的优先级最高这条铁律在自动同步里同样成立。
 *
 * @module dsh-szg-token-report/pricing-sync
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DATA_DIR_NAME, renderOverrides } from './pricing.ts'
import { DEFAULT_PRICING } from './pricing-data.ts'
import type { PricingSyncResult } from './protocol.ts'
import type { ReportService } from './report.ts'
import type { UsageRow } from './pricing-types.ts'

/** OpenRouter 模型清单地址。 */
const OPENROUTER_MODELS = 'https://openrouter.ai/api/v1/models'

/** 抓回清单的缓存文件名。 */
const LIST_CACHE_FILE = 'openrouter-models.json'

/** 同步参数。 */
export interface SyncOptions {
  /** 报表服务（取用量行与价格簿）。 */
  service: ReportService
  /** dsh home。 */
  dshHome: string
  /** 美元 → 人民币汇率。 */
  usdToCny: number
  /** 抓取实现（测试注入；默认用全局 fetch）。 */
  fetchModels?: (url: string) => Promise<unknown>
}

/** 一条 OpenRouter 价格。 */
interface OpenRouterPrice {
  id: string
  promptUsd: number
  completionUsd: number
  cacheReadUsd: number
}

/**
 * 从 OpenRouter 响应里抽出可用价格条目。
 * @param payload - `/api/v1/models` 的响应体。
 * @returns 价格条目列表。
 */
function parseOpenRouter(payload: unknown): OpenRouterPrice[] {
  const record = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
  const list = Array.isArray(record['data']) ? record['data'] : []
  const out: OpenRouterPrice[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const id = typeof entry['id'] === 'string' ? entry['id'] : ''
    const pricing = typeof entry['pricing'] === 'object' && entry['pricing'] !== null
      ? entry['pricing'] as Record<string, unknown>
      : {}
    const prompt = Number(pricing['prompt'])
    const completion = Number(pricing['completion'])
    const cacheRead = Number(pricing['input_cache_read'] ?? pricing['prompt'])
    if (id.length === 0 || !Number.isFinite(prompt) || !Number.isFinite(completion)) continue
    out.push({
      id,
      promptUsd: prompt,
      completionUsd: completion,
      cacheReadUsd: Number.isFinite(cacheRead) ? cacheRead : prompt,
    })
  }
  return out
}

/**
 * 为一个模型名找价格（精确 → 归一 → 去前缀 → 忽略大小写）。
 * @param prices - 价格清单。
 * @param model - 模型名。
 * @returns 命中的价格；未命中返回 undefined。
 */
function matchPrice(prices: readonly OpenRouterPrice[], model: string): OpenRouterPrice | undefined {
  const exact = prices.find(entry => entry.id === model)
  if (exact !== undefined) return exact
  const slash = model.indexOf('/')
  const bare = slash > 0 ? model.slice(slash + 1) : model
  const candidates = [bare, bare.replace(/-0*\d{6,}$/, '')].filter(value => value.length > 0)
  for (const candidate of candidates) {
    const hit = prices.find(entry => entry.id === candidate || entry.id.endsWith(`/${candidate}`))
    if (hit !== undefined) return hit
  }
  const lower = model.toLowerCase()
  return prices.find(entry => entry.id.toLowerCase() === lower || entry.id.toLowerCase().endsWith(`/${lower}`))
}

/**
 * 抓取（带磁盘缓存降级）模型价格清单。
 * @param options - 同步参数。
 * @returns 价格清单与来源说明。
 */
async function loadPrices(options: SyncOptions): Promise<{ prices: OpenRouterPrice[]; origin: string }> {
  const cachePath = join(options.dshHome, DATA_DIR_NAME, LIST_CACHE_FILE)
  const fetcher = options.fetchModels ?? (async (url: string): Promise<unknown> => {
    const response = await fetch(url, { headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  })
  try {
    const payload = await fetcher(OPENROUTER_MODELS)
    const prices = parseOpenRouter(payload)
    if (prices.length === 0) throw new Error('响应中没有可用价格条目')
    try {
      mkdirSync(dirname(cachePath), { recursive: true })
      writeFileSync(cachePath, JSON.stringify({ fetchedAt: new Date().toISOString(), data: payload }), 'utf8')
    } catch {
      // 缓存写不了不影响本次同步。
    }
    return { prices, origin: `OpenRouter 实时（${prices.length} 个模型）` }
  } catch (error) {
    try {
      if (existsSync(cachePath)) {
        const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, unknown>
        const prices = parseOpenRouter(cached['data'])
        if (prices.length > 0) {
          return { prices, origin: `OpenRouter 缓存（${prices.length} 个模型，抓取失败：${String(error)}）` }
        }
      }
    } catch {
      // 缓存也坏了：按无源处理。
    }
    throw new Error(`价格清单抓取失败且无可用缓存：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 执行一次价格同步。
 * @param options - 同步参数。
 * @returns 同步结果（含逐条说明与写入后的价格表状态）。
 */
export async function syncPricing(options: SyncOptions): Promise<PricingSyncResult> {
  const snapshot = await options.service.usageIndexer.snapshot({})
  const book = options.service.priceBook
  const table = book.snapshot()

  // 统计使用中的组合；只在「未登记」时补价。
  const usage = new Map<string, { provider: string; model: string; calls: number; total: number }>()
  for (const row of snapshot.rows as readonly UsageRow[]) {
    const key = `${row.provider}\u0000${row.model}`
    const existing = usage.get(key)
    if (existing === undefined) {
      usage.set(key, { provider: row.provider, model: row.model, calls: 1, total: row.totalTokens })
    } else {
      existing.calls += 1
      existing.total += row.totalTokens
    }
  }
  const missing = [...usage.values()].filter(entry => book.resolve(table, entry.provider, entry.model, Date.now()).entry === undefined)
  const messages: string[] = []
  if (missing.length === 0) {
    return {
      applied: false,
      changed: 0,
      messages: ['全部使用中的模型都已登记价格，无需补价。'],
      pricing: pricingMeta(options.service),
    }
  }

  let loaded: { prices: OpenRouterPrice[]; origin: string }
  try {
    loaded = await loadPrices(options)
  } catch (error) {
    return {
      applied: false,
      changed: 0,
      messages: [
        `未能获取价格清单：${error instanceof Error ? error.message : String(error)}`,
        `未登记组合（${missing.length} 个）：${missing.map(entry => `${entry.provider}::${entry.model}`).join('、')}`,
      ],
      pricing: pricingMeta(options.service),
    }
  }
  messages.push(`价格来源：${loaded.origin}`)

  const overridesPath = book.path
  let existing: Record<string, unknown> = {}
  try {
    if (existsSync(overridesPath)) {
      const parsed = JSON.parse(readFileSync(overridesPath, 'utf8')) as Record<string, unknown>
      if (typeof parsed['pricing'] === 'object' && parsed['pricing'] !== null) {
        existing = { ...(parsed['pricing'] as Record<string, unknown>) }
      }
    }
  } catch {
    // 覆盖文件损坏 → 以空基线继续（本次写入会重建它）。
  }

  const rate = options.usdToCny > 0 ? options.usdToCny : 7.2
  let changed = 0
  for (const entry of missing) {
    const hit = matchPrice(loaded.prices, entry.model)
    if (hit === undefined) {
      messages.push(`未找到：${entry.provider}::${entry.model}（${entry.calls} 次调用）`)
      continue
    }
    const perMillion = (usd: number): number => Math.round(usd * 1e6 * rate * 1e6) / 1e6
    const key = `${entry.provider}::${entry.model}`
    if (existing[key] !== undefined) {
      messages.push(`已有人工覆盖，跳过：${key}`)
      continue
    }
    existing[key] = {
      in_hit: perMillion(hit.cacheReadUsd),
      in_miss: perMillion(hit.promptUsd),
      out: perMillion(hit.completionUsd),
      currency: 'CNY',
      source: 'openrouter',
      resolved_by: 'szg-token-report/sync',
      fetched_at: new Date().toISOString(),
      note: `OpenRouter ${hit.id} 价 × ${rate} 折算`,
    }
    changed += 1
    messages.push(`已补价：${key} → 命中 ${perMillion(hit.cacheReadUsd)} / 未命中 ${perMillion(hit.promptUsd)} / 输出 ${perMillion(hit.completionUsd)} 元每百万 token`)
  }

  if (changed > 0) {
    mkdirSync(dirname(overridesPath), { recursive: true })
    writeFileSync(overridesPath, renderOverrides(existing, {
      updatedAt: new Date().toISOString(),
      updatedBy: 'szg-token-report/sync',
    }), 'utf8')
    messages.push(`已写入覆盖表：${overridesPath}（热加载生效，无需重启）`)
  }

  return {
    applied: changed > 0,
    changed,
    messages,
    pricing: pricingMeta(options.service),
  }
}

/**
 * 当前价格表状态。
 * @param service - 报表服务。
 * @returns 价格表元信息。
 */
function pricingMeta(service: ReportService): PricingSyncResult['pricing'] {
  const overrides = service.priceBook.overrides()
  return {
    path: overrides.path,
    updatedAt: overrides.updatedAt,
    entries: overrides.entries,
    builtinEntries: Object.keys(DEFAULT_PRICING).length,
  }
}
