/**
 * 计价：把会话日志里的用量行换算成「实际支出」与「标价价值」。
 *
 * 迁移自 szg `core/token_stats.py` 的价格层与 `_cost_for`，并做三处升级：
 *
 * 1. **通道维度优先**：查表键序列为 `<provider>::<model>` → `<model>` → 归一实体名 →
 *    去 vendor 前缀的实体名。通道专属价永远压过通用价，因此同一模型名在按量通道与
 *    订阅通道可以被分别定价，不再需要「重名模型不登记」这种回避手法。
 * 2. **支出与价值分离**：订阅套餐（Command Code GOAT / OpenCode Go / 方舟 Agent Plan /
 *    CLIProxyAPI 网关）的边际成本是 0，但报表仍给出按标价估算的价值——否则「包月随便用」
 *    的通道会显示成一片 ¥0，看不出真实用量规模。订阅内未登记标价时不阻断统计，只是价值留空。
 * 3. **价格版本按时间点判定**：DeepSeek 两次调价（2026-08-17 峰谷、2026-09-10 降价）与
 *    2026-09-14 的 pro→Flash 路由，历史记录一律按**当时**价格计费，与 szg 口径一致。
 *
 * @module dsh-szg-token-report/pricing
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  _CANON_MODEL,
  _PRICING_V1,
  _PRICING_V2,
  DEFAULT_PRICING,
  PRICE_CUTOFF_PRO_ROUTE,
  PRICE_CUTOFF_V1_TO_V2,
  PRICE_CUTOFF_V2_TO_V3,
} from './pricing-data.ts'
import { stringOf } from './text.ts'
import type {
  BillingMode,
  CostBreakdown,
  PriceEntry,
  PriceTable,
  PriceVersion,
  ProviderBilling,
  ResolvedPrice,
  UsageRow,
} from './pricing-types.ts'

/**
 * 通道记账口径（`mode: subscription` 的通道边际成本记 0，只报标价价值）。
 *
 * 未列出的通道一律按 `metered` 处理：宁可把一笔订阅误算成按量支出（可人工覆盖），
 * 也不要把真实按量支出静默抹成 0——后者会让报表少算钱且无任何提示。
 *
 * ★本表是**出厂表**，可被 `$DSH_HOME/szg-token-report/billing.json` 覆盖（见
 * {@link BILLING_OVERRIDES_FILE}）：多账号订阅会不断新增通道，覆盖层让「加账号」不必改源码。
 */
export const PROVIDER_BILLING: Record<string, ProviderBilling> = {
  // 工具桥的辅助调用（python 侧 token_stats.db）：没有通道概念，按按量计价。
  '': { mode: 'metered', label: '本机工具（工具桥）' },
  // 订阅套餐：额度内不产生边际费用
  'commandcode': { mode: 'subscription', label: 'Command Code（GOAT 订阅）' },
  'commandcode-claude': { mode: 'subscription', label: 'Command Code Claude（GOAT 订阅）' },
  'opencode-go': { mode: 'subscription', label: 'OpenCode Go（订阅）' },
  // 第二个 OpenCode Go 账号（2026-10-13 接入，路由 id 无内置声明，故在此登记）。
  // ★必须登记：未列出的通道一律按 metered 处理，会把「订阅内、边际成本为 0」的调用
  //   算成真实支出（实测未登记时 glm-5.3-flash 的 96K token 被记成 ¥0.97 支出）。
  'opencode-go2': { mode: 'subscription', label: 'OpenCode Go 2（订阅）' },
  'ark': { mode: 'subscription', label: '火山方舟（Agent Plan 订阅）' },
  'ark-auto': { mode: 'subscription', label: '火山方舟（Agent Plan 订阅）' },
  'cliproxy': { mode: 'subscription', label: 'CLIProxyAPI 网关（ChatGPT/Codex 订阅）' },
  // Cline 通道目前只声明 `cline-pass/*`（订阅专属 id，服务端 creditsUsed 恒为 0），故记订阅。
  // ★若把上游按量 id（`anthropic/claude-*` 等）也加进该路由，它们同样会被记成边际成本 0——那时
  //   必须把这一行删掉改回按量，否则静默少算支出（账户卡的 `cline-credits` 适配器会在最近调用里
  //   出现非 cline-pass/* 记录时明确告警）。
  'cline': { mode: 'subscription', label: 'Cline（ClinePass 订阅）' },
  // 按量付费通道
  'ark-api': { mode: 'metered', label: '火山方舟（API 按量）' },
  'deepseek-official': { mode: 'metered', label: 'DeepSeek 官方' },
  'openrouter': { mode: 'metered', label: 'OpenRouter' },
  'zhipu': { mode: 'metered', label: '智谱' },
  'moonshotai-cn': { mode: 'metered', label: '月之暗面（Kimi）' },
}

/** 价格覆盖文件名（位于 `$DSH_HOME/szg-token-report/`）。 */
export const PRICING_OVERRIDES_FILE = 'pricing.overrides.json'

/**
 * 记账口径覆盖文件名（位于 `$DSH_HOME/szg-token-report/`）。
 *
 * ★为什么要有它：`PROVIDER_BILLING` 是**编译进源码**的常量，而「多账号订阅」会不断新增通道
 * （`opencode-go2`、以后 `commandcode2`…）。没有覆盖层时，每加一个订阅账号都要改源码 + 重启宿主，
 * 而漏登记的后果是**静默把订阅内的调用算成真金白银**（实测 96K token 被记成 ¥0.97 支出）。
 * 覆盖文件由账号管理插件在加账号时写、本插件按 mtime 热加载，两边都不需要重启。
 *
 * 形状：`{ "version": 1, "providers": { "<通道>": { "mode": "subscription|metered|mixed", "label": "…" } } }`
 * 优先级：覆盖层 > 出厂表 > 「未登记按按量保守计」（宁可多算，也不静默抹零）。
 */
export const BILLING_OVERRIDES_FILE = 'billing.json'

/** 数据目录名（位于 `$DSH_HOME/`）。 */
export const DATA_DIR_NAME = 'szg-token-report'

/**
 * 解析 `YYYY-MM-DD` 或 `YYYY-MM-DD HH:MM:SS` 为**本地时区**时间戳。
 *
 * 与 szg 侧一致：会话时间戳与价格分界都按本机（北京时间）口径比较，
 * 不引入 UTC 转换，免得峰谷判定与调价分界整体偏移 8 小时。
 * @param stamp - 时间字符串。
 * @returns epoch 毫秒；无法解析时返回 NaN。
 */
export function parseLocalStamp(stamp: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(stamp.trim())
  if (match === null) return Number.NaN
  const [, year, month, day, hour, minute, second] = match
  return new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour ?? '0'),
    Number(minute ?? '0'),
    Number(second ?? '0'),
    0,
  ).getTime()
}

const CUTOFF_V1_V2 = parseLocalStamp(PRICE_CUTOFF_V1_TO_V2)
const CUTOFF_V2_V3 = parseLocalStamp(PRICE_CUTOFF_V2_TO_V3)
const CUTOFF_PRO_ROUTE = parseLocalStamp(PRICE_CUTOFF_PRO_ROUTE)

/**
 * 按记录时间判定价格版本。
 * @param ts - 事件时间（epoch 毫秒）。
 * @returns 0 = V1（固定价）/ 1 = V2（峰谷价）/ 2 = V3（降价后现行价）。
 */
export function priceVersion(ts: number): PriceVersion {
  if (!Number.isFinite(ts)) return 2
  if (ts < CUTOFF_V1_V2) return 0
  if (ts < CUTOFF_V2_V3) return 1
  return 2
}

/**
 * 计费实体归一：旧名 / 内测名 / 别名 → 现行官方名。
 * @param model - 原始模型名。
 * @returns 归一后的计费实体名（未收录则原样返回）。
 */
export function canonicalModel(model: string): string {
  const trimmed = model.trim()
  return _CANON_MODEL[trimmed] ?? trimmed
}

/**
 * 去掉 `vendor/` 前缀（仅在原样查表失败时作为末位候选）。
 * @param model - 原始模型名。
 * @returns 去掉首个路径段后的名字；无前缀时原样返回。
 */
function stripVendor(model: string): string {
  const slash = model.indexOf('/')
  return slash > 0 ? model.slice(slash + 1) : model
}

/**
 * 是否 DeepSeek 高峰时段：北京时间工作日 9:00-12:00 与 14:00-18:00（周末全天低谷）。
 * @param ts - 事件时间（epoch 毫秒）。
 * @returns 是否高峰。
 */
export function isPeakTime(ts: number): boolean {
  const at = new Date(ts)
  const weekday = at.getDay()
  if (weekday === 0 || weekday === 6) return false
  const hour = at.getHours()
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

/** 覆盖文件里允许的元数据键（与 szg 的 `_OVERRIDE_META_KEYS` 同口径）。 */
const OVERRIDE_META_KEYS = new Set([
  'currency', 'unit_kind', 'source', 'source_url', 'resolved_by', 'fetched_at', 'as_of', 'note',
])

/**
 * 把覆盖表的条目合并进基础表（就地）。数字写进价格字段，元数据字符串原样保留——
 * szg 侧的教训是旧实现对所有值 `float()`，遇到 `currency: "CNY"` 直接抛错并整体放弃合并。
 * @param base - 基础价格表（被就地修改）。
 * @param overrides - 覆盖条目。
 */
function mergeOverrides(base: PriceTable, overrides: Record<string, unknown>): void {
  for (const [key, raw] of Object.entries(overrides)) {
    if (typeof raw !== 'object' || raw === null) continue
    const merged: PriceEntry = { ...(base[key] ?? {}) }
    for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === null || typeof value === 'boolean') continue
      if (typeof value === 'number') {
        (merged as Record<string, number>)[field] = value
        continue
      }
      const text = stringOf(value).trim()
      if (OVERRIDE_META_KEYS.has(field)) {
        (merged as Record<string, string>)[field] = text
        continue
      }
      const parsed = Number(text)
      if (Number.isFinite(parsed)) (merged as Record<string, number>)[field] = parsed
      else (merged as Record<string, string>)[field] = text
    }
    base[key] = merged
  }
}

/** 覆盖文件的读取结果（含元信息，供报表展示「价格表更新于」）。 */
export interface OverrideSnapshot {
  /** 覆盖条目。 */
  pricing: Record<string, unknown>
  /** 写入时间（覆盖文件自报。 */
  updatedAt: string | null
  /** 覆盖条目数。 */
  entries: number
  /** 覆盖文件路径。 */
  path: string
}

/**
 * 价格簿：基础表 + 覆盖表的合并视图，按覆盖文件 mtime 热加载。
 *
 * 一次报表请求内价格必须恒定（否则会出现前半段旧价、后半段新价的混合报表），
 * 所以调用方在请求开始时取一次 {@link PriceBook.snapshot}，整轮复用它。
 */
export class PriceBook {
  private readonly overridesPath: string

  private readonly billingPath: string

  private cached: PriceTable | null = null

  private cachedStamp = Number.NaN

  private overridesStamp = Number.NaN

  private cachedOverrides: OverrideSnapshot | null = null

  private cachedBilling: Map<string, ProviderBilling> | null = null

  private billingStamp = Number.NaN

  /**
   * @param dshHome - dsh home 绝对路径（覆盖文件位于其 szg-token-report 子目录）。
   */
  constructor(dshHome: string) {
    this.overridesPath = join(dshHome, DATA_DIR_NAME, PRICING_OVERRIDES_FILE)
    this.billingPath = join(dshHome, DATA_DIR_NAME, BILLING_OVERRIDES_FILE)
  }

  /** 覆盖文件路径（诊断与前端展示用）。 */
  get path(): string {
    return this.overridesPath
  }

  /** 记账口径覆盖文件路径（诊断用）。 */
  get billingOverridesPath(): string {
    return this.billingPath
  }

  /**
   * 记账口径的覆盖层（按文件 mtime 热加载；缺失/损坏都退化为空，绝不阻塞报表）。
   * @returns 通道 → 口径。
   */
  billingOverrides(): Map<string, ProviderBilling> {
    const stamp = fileStamp(this.billingPath)
    if (this.cachedBilling !== null && stamp === this.billingStamp) return this.cachedBilling
    const out = new Map<string, ProviderBilling>()
    try {
      if (existsSync(this.billingPath)) {
        const parsed: unknown = JSON.parse(readFileSync(this.billingPath, 'utf8'))
        const providers = typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>)['providers']
          : undefined
        if (typeof providers === 'object' && providers !== null) {
          for (const [provider, raw] of Object.entries(providers as Record<string, unknown>)) {
            if (typeof raw !== 'object' || raw === null) continue
            const row = raw as Record<string, unknown>
            const mode = row['mode'] === 'subscription' || row['mode'] === 'metered' || row['mode'] === 'mixed'
              ? row['mode']
              : null
            if (mode === null) continue
            const label = stringOf(row['label']).trim()
            out.set(provider, { mode, label: label.length > 0 ? label : provider })
          }
        }
      }
    } catch {
      // 损坏即按「无覆盖」：报表继续可用，口径退回出厂表。
      out.clear()
    }
    this.cachedBilling = out
    this.billingStamp = stamp
    return out
  }

  /**
   * 一个通道的记账口径：**覆盖层 > 出厂表 > 未登记（按按量保守计）**。
   * @param provider - 通道 id。
   * @returns 口径。
   */
  billingFor(provider: string): ProviderBilling {
    const override = this.billingOverrides().get(provider)
    if (override !== undefined) return override
    return PROVIDER_BILLING[provider] ?? { mode: 'metered', label: provider.length > 0 ? provider : '未知通道' }
  }

  /**
   * 当前覆盖内容（文件缺失/损坏都退化为空，绝不阻塞报表）。
   * @returns 覆盖快照。
   */
  overrides(): OverrideSnapshot {
    const stamp = fileStamp(this.overridesPath)
    if (this.cachedOverrides !== null && stamp === this.overridesStamp) return this.cachedOverrides
    let pricing: Record<string, unknown> = {}
    let updatedAt: string | null = null
    try {
      if (existsSync(this.overridesPath)) {
        const parsed: unknown = JSON.parse(readFileSync(this.overridesPath, 'utf8'))
        if (typeof parsed === 'object' && parsed !== null) {
          const record = parsed as Record<string, unknown>
          if (typeof record['pricing'] === 'object' && record['pricing'] !== null) {
            pricing = record['pricing'] as Record<string, unknown>
          }
          const stampValue = record['updatedAt'] ?? record['updated_at']
          if (typeof stampValue === 'string') updatedAt = stampValue
        }
      }
    } catch {
      // 覆盖文件损坏时按「无覆盖」继续：报表仍可用，价格退回出厂表。
      pricing = {}
      updatedAt = null
    }
    this.cachedOverrides = {
      pricing,
      updatedAt,
      entries: Object.keys(pricing).length,
      path: this.overridesPath,
    }
    this.overridesStamp = stamp
    return this.cachedOverrides
  }

  /**
   * 合并后的价格表（按覆盖文件 mtime 热加载）。
   * @returns 价格表快照；调用方在一次聚合内复用它。
   */
  snapshot(): PriceTable {
    const stamp = fileStamp(this.overridesPath)
    if (this.cached !== null && stamp === this.cachedStamp) return this.cached
    const table: PriceTable = { ...DEFAULT_PRICING }
    mergeOverrides(table, this.overrides().pricing)
    this.cached = table
    this.cachedStamp = stamp
    return table
  }

  /**
   * 解析一行用量的价格来源。
   * @param table - 价格表快照。
   * @param provider - 通道 id。
   * @param model - 模型名。
   * @param ts - 事件时间。
   * @returns 计价来源（含版本、计费方式与备注）。
   */
  resolve(table: PriceTable, provider: string, model: string, ts: number): ResolvedPrice {
    const version = priceVersion(ts)
    const billing: ProviderBilling = this.billingFor(provider)
    const canonical = canonicalModel(model)

    // DeepSeek 官方路由：2026-09-14 12:00 起 pro 请求全部由 V4.1 Flash 承接，按 Flash 计价。
    if (canonical === 'deepseek-v4-pro' && version === 2 && ts >= CUTOFF_PRO_ROUTE) {
      const flash = table['deepseek-flash']
      if (flash !== undefined) {
        return {
          entry: { ...flash, note: '9-14 起按 Flash 价计费' },
          version,
          billingMode: billing.mode === 'subscription' ? 'subscription' : 'metered',
          billing,
          canonical,
          note: '9-14 起 pro 请求路由到 V4.1 Flash，按 Flash 价计费',
        }
      }
    }

    // 查表键序列：通道专属价 → 原名 → 归一实体名 → 去 vendor 前缀（再归一）。
    // 末位两级是「标价估算」的来源：聚合通道常用 `vendor/model` 形式，而归一表与出厂表
    // 用的是不带前缀的官方名（如 commandcode 的 `deepseek/deepseek-v4.1-flash` → `deepseek-flash`）。
    const bare = stripVendor(model)
    const keys = [
      `${provider}::${model}`,
      model,
      canonical,
      bare,
      canonicalModel(bare),
      stripVendor(canonical),
    ]
    const base = table[canonical] ?? table[model]

    // ① 历史价优先：V1/V2 时期只覆盖 DeepSeek 两个计费实体，命中即按当时价计费
    //    （现行表在这些时间点上价格不同，先查现行表会把历史记录按新价算）。
    const historical = version === 0 ? _PRICING_V1 : version === 1 ? _PRICING_V2 : null
    if (historical !== null) {
      const hit = historical[canonical] ?? historical[model]
      if (hit !== undefined) {
        const entry: PriceEntry = { ...hit, currency: base?.currency ?? 'CNY' }
        if (version === 0) delete entry.peak_mult
        else entry.peak_mult = base?.peak_mult ?? 2
        return { entry, version, billingMode: 'metered', billing, canonical }
      }
    }

    // ② DeepSeek 官方路由：2026-09-14 12:00 起 pro 请求全部由 V4.1 Flash 承接，按 Flash 计价。
    if (canonical === 'deepseek-v4-pro' && version === 2 && ts >= CUTOFF_PRO_ROUTE) {
      const flash = table['deepseek-flash'] ?? base
      if (flash !== undefined) {
        return {
          entry: { ...flash, note: '9-14 起按 Flash 价计费' },
          version,
          billingMode: billing.mode === 'subscription' ? 'subscription' : 'metered',
          billing,
          canonical,
          note: '9-14 起 pro 请求路由到 V4.1 Flash，按 Flash 价计费',
        }
      }
    }

    for (const key of keys) {
      const entry = table[key]
      if (entry === undefined) continue
      return {
        entry,
        version,
        billingMode: billing.mode === 'subscription' ? 'subscription' : 'metered',
        billing,
        canonical,
        ...(key !== model && key !== canonical ? { note: `按 ${key} 的标价估算` } : {}),
      }
    }
    // 订阅通道的未登记模型：边际成本**已知为 0**（套餐已付费），只是没有标价可估算价值。
    // 这与「未登记」（价格未知、金额不可信）是两种信号，不能混为一谈——前者进未计价预警
    // 会诱导用户去补一个本来就不该有的价。
    if (billing.mode === 'subscription') {
      return {
        version,
        billingMode: 'subscription',
        billing,
        canonical,
        note: '订阅内，无标价可估值',
      }
    }
    return { version, billingMode: 'unpriced', billing, canonical }
  }

  /**
   * 按解析出的价格计算支出与标价价值。
   * @param resolved - {@link resolve} 的结果。
   * @param usage - 一次调用的用量（token 计费）；按次/按单元计费时省略。
   * @param units - 单元用量（张 / 秒 / 次）；按单元计费时给出。
   * @param calls - 调用次数（按次计费时给出，默认 1）。
   * @param ts - 事件时间（峰谷判定）。
   * @returns 计价结果。
   */
  compute(
    resolved: ResolvedPrice,
    usage?: Pick<UsageRow, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>,
    units = 0,
    calls = 1,
    ts = Number.NaN,
  ): CostBreakdown {
    const entry = resolved.entry
    const currency = entry?.currency ?? 'CNY'
    if (entry === undefined) {
      // 订阅通道：支出为 0 是事实，价值留空是事实（没有标价），两者都必须如实表达。
      if (resolved.billingMode === 'subscription') {
        return {
          cost: 0,
          listCost: null,
          currency,
          billingMode: 'subscription',
          kind: 'none',
          peak: false,
          ...(resolved.note === undefined ? {} : { note: resolved.note }),
        }
      }
      return { cost: null, listCost: null, currency, billingMode: 'unpriced', kind: 'none', peak: false }
    }
    const isSubscription = resolved.billingMode === 'subscription'
    const charge = (value: number): CostBreakdown => ({
      cost: isSubscription ? 0 : value,
      listCost: value,
      currency,
      billingMode: resolved.billingMode,
      kind: 'token',
      peak: false,
      ...(resolved.note === undefined ? {} : { note: resolved.note }),
    })

    if (entry.per_call !== undefined) {
      const value = entry.per_call * Math.max(calls, 0)
      return {
        cost: isSubscription ? 0 : value,
        listCost: value,
        currency,
        billingMode: resolved.billingMode,
        kind: 'per_call',
        peak: false,
        ...(entry.unit_kind === undefined ? {} : { unitKind: entry.unit_kind }),
      }
    }
    if (entry.per_unit !== undefined) {
      const effectiveUnits = units > 0 ? units : calls
      const value = entry.per_unit * Math.max(effectiveUnits, 0)
      return {
        cost: isSubscription ? 0 : value,
        listCost: value,
        currency,
        billingMode: resolved.billingMode,
        kind: 'per_unit',
        peak: false,
        ...(entry.unit_kind === undefined ? {} : { unitKind: entry.unit_kind }),
      }
    }
    if (usage === undefined) return charge(0)

    const peak = entry.peak_mult !== undefined && entry.peak_mult > 1 && Number.isFinite(ts) && isPeakTime(ts)
    const factor = peak ? entry.peak_mult ?? 1 : 1
    // 缓存命中/未命中：dsh 的 TokenUsage 是互斥分桶（inputTokens = 未缓存输入），
    // provider 未报缓存字段时全部按未命中计——宁可高估，不可少算。
    const hit = Math.max(usage.cacheReadTokens, 0)
    const miss = Math.max(usage.inputTokens, 0) + Math.max(usage.cacheWriteTokens, 0)
    const out = Math.max(usage.outputTokens, 0)
    const value = (
      (hit / 1e6) * (entry.in_hit ?? entry.in_miss ?? 0) * factor
      + (miss / 1e6) * (entry.in_miss ?? 0) * factor
      + (out / 1e6) * (entry.out ?? 0) * factor
    )
    const result = charge(value)
    result.peak = peak
    return result
  }
}

/**
 * 写入价格覆盖文件的内容（供一键同步/人工编辑共用同一格式）。
 * @param pricing - 待写入的条目。
 * @param meta - 附加元信息（写入时间、来源）。
 * @returns 可落盘的 JSON 文本。
 */
export function renderOverrides(pricing: Record<string, unknown>, meta: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ ...meta, pricing }, null, 2)}\n`
}

/**
 * 覆盖文件当前 mtime（不存在记 NaN）。
 * @param path - 覆盖文件路径。
 * @returns mtime 毫秒；不可读时为 NaN。
 */
export function fileStamp(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return Number.NaN
  }
}

/** 未登记价格的占位条目（前端「未计价预警」用）。 */
export interface UnpricedEntry {
  /** 通道。 */
  provider: string
  /** 模型名。 */
  model: string
  /** 该组合的调用次数。 */
  calls: number
  /** 该组合的 token 合计。 */
  tokens: number
}

/** 计费方式的可读标签。 */
export function billingLabel(mode: BillingMode): string {
  switch (mode) {
    case 'metered': return '按量'
    case 'subscription': return '订阅内'
    case 'unpriced': return '未登记'
  }
}
