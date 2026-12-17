/**
 * OpenCode Go 订阅用量（`GET https://opencode.ai/zen/go/v1/usage`）。
 *
 * 该端点由 opencode 官方提供（`anomalyco/opencode` PR #16513，2026-08-11 合并）。
 * 实测响应（2026-09-14）：
 *
 * ```json
 * {"usage":{"rolling":{"status":"rate-limited","percent":100,"resetsAt":"2026-09-14T16:20:49.879Z"},
 *           "weekly":{"status":"ok","percent":40,"resetsAt":"2026-09-21T00:00:00.879Z"},
 *           "monthly":{"status":"ok","percent":64,"resetsAt":"2026-10-10T15:24:10.879Z"}}}
 * ```
 *
 * 合并时的初版形状是 `{rollingUsage:{status,resetInSec,usagePercent}}`，两种都解析，避免上游回滚即失效。
 *
 * 三个周期**互相独立**：同一批请求可能同时受滚动、每周、每月窗口约束，因此只做逐窗口百分比 +
 * 重置时间，绝不把周期相加，也不把百分比折算成 token 或金额（套餐额度不在本插件里写死）。
 *
 * @module dsh-szg-token-report/accounts/adapters/opencode-go
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, getJson, numberOf, percentOf, stringOfValue, timeOf } from '../http.ts'
import type { AccountWindow, AccountWindowKind } from '../../protocol.ts'

/** 周期展示名。窗口长度属套餐定义，这里只描述周期身份，不涉及任何额度数字。 */
const WINDOW_LABELS: Record<AccountWindowKind, string> = {
  rolling: '滚动（5 小时）',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
}

/** 新版响应里的周期键 → 周期身份。 */
const NEW_KEYS: Array<[string, AccountWindowKind]> = [
  ['rolling', 'rolling'],
  ['weekly', 'weekly'],
  ['monthly', 'monthly'],
]

/** 初版响应里的周期键 → 周期身份（`rollingUsage` 形式）。 */
const LEGACY_KEYS: Array<[string, AccountWindowKind]> = [
  ['rollingUsage', 'rolling'],
  ['weeklyUsage', 'weekly'],
  ['monthlyUsage', 'monthly'],
]

/**
 * 归一一个周期窗口。
 * @param kind - 周期身份。
 * @param raw - 供应商给出的周期对象。
 * @param now - 判定「重置时间是否已过」的当前时间。
 * @returns 周期窗口；缺百分比时为 null。
 */
function windowOf(kind: AccountWindowKind, raw: unknown, now: number): AccountWindow | null {
  const record = asRecord(raw)
  const percentUsed = percentOf(record['percent'] ?? record['usagePercent'])
  if (percentUsed === null) return null
  const resetsAt = timeOf(record['resetsAt'])
  const resetInSec = numberOf(record['resetInSec'])
  const status = stringOfValue(record['status']) === 'rate-limited' ? 'rate-limited' : 'ok'
  return {
    kind,
    label: WINDOW_LABELS[kind],
    percentUsed,
    percentRemaining: 100 - percentUsed,
    // 该接口只给百分比：金额三个字段显式置 null（**不能省略**——省略会变成 undefined，
    // 渲染层按 null 判空时就会显示出「已用 — / —」这种假值）。
    usedAmount: null,
    totalAmount: null,
    remainingAmount: null,
    unit: null,
    resetsAt,
    resetInSec: resetInSec === null ? null : Math.max(0, Math.round(resetInSec)),
    // 起点：适配器只负责「供应商直接下发的口径」；滚动/每周的起点由展示层按固定窗口长倒推，
    // 月度只能近似推算（见 format.ts 的 deriveWindowStart）。这里如实置空，不冒充供应商数据。
    startsAt: null,
    startsAtApproximate: false,
    status: status === 'rate-limited' || percentUsed >= 100 ? 'rate-limited' : 'ok',
    // 重置时间已过但供应商还没给出新数据：如实标注，不自行恢复成满额。
    awaitingUpdate: resetsAt !== null && resetsAt <= now,
  }
}

/**
 * 解析用量响应（兼容新版 `usage.*` 与初版 `*Usage` 两种形状）。
 * @param body - `/zen/go/v1/usage` 的 JSON。
 * @param now - 当前时间（epoch 毫秒），用于判定重置是否已过。
 * @returns 周期窗口列表（滚动 → 每周 → 每月）。
 * @throws AccountQueryError - 两种形状都解析不出任何周期。
 */
export function parseOpencodeGoUsage(body: unknown, now = Date.now()): AccountWindow[] {
  const record = asRecord(body)
  const container = asRecord(record['usage'])
  const source = Object.keys(container).length > 0 ? container : record
  const keys = Object.keys(container).length > 0 ? NEW_KEYS : LEGACY_KEYS
  const windows: AccountWindow[] = []
  for (const [key, kind] of keys) {
    const window = windowOf(kind, source[key], now)
    if (window !== null) windows.push(window)
  }
  if (windows.length === 0) {
    throw new AccountQueryError('malformed', '响应里没有可识别的用量周期（供应商接口可能已变更）')
  }
  return windows
}

/** OpenCode Go 订阅用量适配器。 */
export const opencodeGoUsageAdapter: AccountAdapter = {
  id: 'opencode-go-usage',
  defaultBaseUrl: 'https://opencode.ai',
  allowsBaseUrlOverride: true,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const body = await getJson({
      url: `${base}/zen/go/v1/usage`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      classifyFailure: classifyFailure,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    return { windows: parseOpencodeGoUsage(body) }
  },
}

/**
 * 把该端点的失败语义翻成中文分类：403 既可能是「没有 Go 订阅」，也可能是反爬拦截。
 * @param status - HTTP 状态码。
 * @param body - 响应文本（只用于判断关键词，不进入消息）。
 * @returns 分类结果；不认得时 undefined（用默认映射）。
 */
function classifyFailure(status: number, body: string): AccountQueryError | undefined {
  if (body.includes('EntitlementError')) {
    return new AccountQueryError('entitlement', '当前账号没有 OpenCode Go 订阅', status)
  }
  if (body.includes('AuthError')) {
    return new AccountQueryError('auth', '凭据无效或已过期（HTTP 401）', status)
  }
  if (body.includes('cloudflare_error') || body.includes('Access denied')) {
    return new AccountQueryError('http', '被上游反爬拦截（Cloudflare），请稍后刷新', status)
  }
  return undefined
}
