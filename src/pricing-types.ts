/**
 * 价格与计费的类型定义（无运行时代码）。
 *
 * 与 szg 侧 `token_stats.py` 的价格表结构对齐，并新增两项能力：
 *  - **provider 维度**：同一模型名在不同通道的价格与计费方式不同（官方按量 / 订阅套餐内
 *    / 免费槽），szg 侧 token_log 无 provider 维度，只能靠「重名不登记」回避；
 *    dsh 侧会话日志明确记录 provider，所以这里把通道作为一等维度。
 *  - **标价价值 vs 实际支出分离**：订阅套餐内调用实际支出为 0，但仍给出按标价估算的
 *    「价值」，否则「包月随便用」的通道在报表里会显示成一片 0，看不出用量规模。
 *
 * @module dsh-szg-token-report/pricing-types
 */

/** 一个模型的计价条目。 */
export interface PriceEntry {
  /** 缓存命中输入的单价（元/百万 token）。 */
  in_hit?: number
  /** 缓存未命中输入的单价（元/百万 token）。 */
  in_miss?: number
  /** 输出的单价（元/百万 token）。 */
  out?: number
  /** 币种（当前仅 CNY）。 */
  currency?: string
  /** 高峰倍率（DeepSeek 峰谷定价：高峰 = 空闲 × 该值）。 */
  peak_mult?: number
  /** 按次计费单价（元/次，如搜索 API）；存在时忽略 token 字段。 */
  per_call?: number
  /** 按单元计费单价（元/张、元/秒等）；存在时忽略 token 字段。 */
  per_unit?: number
  /** 单元名称（张 / 秒 / 次）。 */
  unit_kind?: string
  /** 计价备注（如「订阅内按标价估算」「9-14 起按 Flash 价计费」）。 */
  note?: string
}

/** 价格表：模型名 → 计价条目。键大小写敏感，必须与官方模型名一致。 */
export type PriceTable = Record<string, PriceEntry>

/** 计费方式：按量付费 / 订阅套餐内（边际成本 0）/ 未登记。 */
export type BillingMode = 'metered' | 'subscription' | 'unpriced'

/** 供应商记账口径。 */
export interface ProviderBilling {
  /** 该通道的计费方式。 */
  mode: 'metered' | 'subscription'
  /** 展示名（报表里给通道标注来源）。 */
  label: string
}

/** 价格版本：0 = V1（2026-08-17 前固定价）/ 1 = V2（峰谷价）/ 2 = V3（降价后现行价）。 */
export type PriceVersion = 0 | 1 | 2

/** 一次计价所用的价格来源。 */
export interface ResolvedPrice {
  /** 命中的计价条目；未登记时为 undefined。 */
  entry?: PriceEntry
  /** 价格版本。 */
  version: PriceVersion
  /** 计费方式。 */
  billingMode: BillingMode
  /** 通道记账口径（未登记通道按按量处理）。 */
  billing: ProviderBilling
  /** 计费实体名（归一后的官方模型名）。 */
  canonical: string
  /** 该条目的补充说明（版本迁移 / 路由 / 订阅口径）。 */
  note?: string
}

/** 计价结果。 */
export interface CostBreakdown {
  /** 实际支出（元）；未登记价格时为 null。 */
  cost: number | null
  /** 按标价估算的用量价值（元）；订阅通道也有值，未登记时为 null。 */
  listCost: number | null
  /** 币种。 */
  currency: string
  /** 计费方式。 */
  billingMode: BillingMode
  /** 计价形态。 */
  kind: 'token' | 'per_call' | 'per_unit' | 'none'
  /** 是否命中高峰段（仅 token 计费且条目声明 peak_mult 时有意义）。 */
  peak: boolean
  /** 按单元计费的单元名。 */
  unitKind?: string
  /** 计价备注。 */
  note?: string
}

/** 一行用量（一次计费事件：会话日志里的模型调用，或工具桥的辅助调用）。 */
export interface UsageRow {
  /** 事件时间（epoch 毫秒）。 */
  ts: number
  /** 用量来源：`llm` = 会话日志里的模型调用；`tool` = 工具桥的辅助/媒体调用。 */
  origin: 'llm' | 'tool'
  /** 来源标签（`tool` 类用：vision / search / image_gen / video_gen …；`llm` 类为 `llm`）。 */
  source: string
  /** 会话 id（工具类用量无会话归因时为空串）。 */
  sessionId: string
  /** 会话内事件序号（同会话内唯一，用于去重）；工具类为 0。 */
  seq: number
  /** 供应商通道 id。 */
  provider: string
  /** 模型名（原样，未归一）。 */
  model: string
  /** 单元用量（按单元计费的模型用：张 / 秒）。 */
  units: number
  /** 未缓存输入 token。 */
  inputTokens: number
  /** 输出 token。 */
  outputTokens: number
  /** 缓存命中读取 token。 */
  cacheReadTokens: number
  /** 缓存写入 token。 */
  cacheWriteTokens: number
  /** 推理 token（含在输出内，仅用于展示）。 */
  reasoningTokens: number
  /** provider 上报的总量（缺失时由输入+输出推导）。 */
  totalTokens: number
}
