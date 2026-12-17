/**
 * OpenAI Codex（ChatGPT Plus/Pro 订阅）额度（`GET https://chatgpt.com/backend-api/wham/usage`）。
 *
 * 实测响应（2026-10-10，本机真实账号，`plan_type: prolite`）：
 *
 * ```json
 * {"plan_type":"prolite",
 *  "rate_limit":{"allowed":true,"limit_reached":false,
 *                "primary_window":{"used_percent":73,"limit_window_seconds":604800,
 *                                  "reset_after_seconds":577339,"reset_at":1792215730},
 *                "secondary_window":null},
 *  "code_review_rate_limit":null,
 *  "credits":{"has_credits":false,"unlimited":false,"overage_limit_reached":false,"balance":"0"},
 *  "spend_control":{"reached":false,"individual_limit":null},
 *  "rate_limit_reset_credits":{"available_count":1,"applicable_available_count":0}}
 * ```
 *
 * 三个必须按实测来、不能按直觉来的点：
 *
 *  1. **绝不按字段位置判断周期**。`primary_window` / `secondary_window` 只是槽位名，
 *     周期身份由**各自的 `limit_window_seconds`** 决定：本机账号的 `primary_window` 是
 *     `604800`（**一周**）而 `secondary_window` 为 null —— 把它当「5 小时窗口」会把
 *     一个七天的额度误标成五小时（同业项目正为此改过一版）。因此这里一律按时长归类。
 *  2. **`reset_at` 是 unix 秒**（不是毫秒）：`1792215730` = 2026-10-17T05:42:10Z。
 *     直接当毫秒会得到 1970 年。
 *  3. **`used_percent` 是「已用」**（0~100 的整数），不是剩余。
 *
 * 令牌来自 harness 的授权记录（`llm-pi-ai/openai-codex` 的 `payload.access`），
 * 由账户配置的 `recordKey`/`recordField` 指明；本适配器只接收解析好的 Bearer 令牌，
 * 因此 **ChatGPT 的 `chatgpt-account-id` 头不是必需**（实测加不加都返回 200）。
 *
 * @module dsh-szg-token-report/accounts/adapters/codex
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, booleanOf, getJson, numberOf, percentOf } from '../http.ts'
import type { AccountBalance, AccountWindow, AccountWindowKind } from '../../protocol.ts'

/** 用量接口地址。 */
export const CODEX_USAGE_BASE = 'https://chatgpt.com'
/** 用量路径。 */
export const CODEX_USAGE_PATH = '/backend-api/wham/usage'
/** 令牌在授权记录里的字段路径（与账户配置的 `recordField` 对应）。 */
export const CODEX_TOKEN_FIELD = 'access'

/** 时长 → 周期身份。判定容差 ±60 秒（上游会有几秒抖动）。 */
const KNOWN_WINDOWS: Array<[number, AccountWindowKind, string]> = [
  [5 * 60 * 60, 'rolling', '滚动（5 小时）'],
  [24 * 60 * 60, 'daily', '每日'],
  [7 * 24 * 60 * 60, 'weekly', '每周'],
  [30 * 24 * 60 * 60, 'monthly', '每月'],
]

/** 币种：Codex 的附加额度以美元计价。 */
const CURRENCY = 'USD'

/**
 * 由时长推出周期身份与展示名。
 * @param seconds - 窗口时长（秒）。
 * @returns 周期身份与展示名。
 */
function classifyWindow(seconds: number | null): { kind: AccountWindowKind; label: string } {
  if (seconds !== null) {
    for (const [expected, kind, label] of KNOWN_WINDOWS) {
      if (Math.abs(seconds - expected) <= 60) return { kind, label }
    }
    // 未知时长：如实按小时/天描述，不硬塞进某个已知档位。
    if (seconds >= 3600 && seconds % 3600 === 0) return { kind: 'rolling', label: `窗口（${seconds / 3600} 小时）` }
    if (seconds >= 86400) return { kind: 'daily', label: `窗口（${(seconds / 86400).toFixed(1)} 天）` }
    return { kind: 'rolling', label: `窗口（${Math.round(seconds / 60)} 分钟）` }
  }
  return { kind: 'rolling', label: '滚动窗口' }
}

/**
 * 解析一个窗口槽位。
 * @param raw - `primary_window` / `secondary_window` 的原值。
 * @param prefix - 展示名前缀（代码评审窗口用）。
 * @param limitReached - 该组限流是否已触顶。
 * @returns 周期窗口；槽位为空时为 null。
 */
function windowOf(raw: unknown, prefix: string, limitReached: boolean): AccountWindow | null {
  const record = asRecord(raw)
  if (Object.keys(record).length === 0) return null
  const seconds = numberOf(record['limit_window_seconds'])
  const { kind, label } = classifyWindow(seconds)
  const usedPercent = percentOf(record['used_percent'])
  const resetSeconds = numberOf(record['reset_at'])
  const resetAfter = numberOf(record['reset_after_seconds'])
  // 供应商直接给了窗口时长（`limit_window_seconds`）：起点 = 终点 − 窗口长，这是**精确值**，
  // 不是按周期身份猜的。时长缺失时留空，由展示层按已知窗口长兜底。
  const startsAt = resetSeconds !== null && seconds !== null ? resetSeconds * 1000 - seconds * 1000 : null
  return {
    kind,
    label: `${prefix}${label}`,
    percentUsed: usedPercent,
    percentRemaining: usedPercent === null ? null : 100 - usedPercent,
    // 该接口只给百分比与时长，不给绝对用量：余额类数字一律留空，不用百分比反推一个假的美元数。
    usedAmount: null,
    totalAmount: null,
    remainingAmount: null,
    unit: null,
    // 秒 → 毫秒：上层统一按毫秒渲染，换算只在这一处发生。
    resetsAt: resetSeconds === null ? null : resetSeconds * 1000,
    resetInSec: resetAfter,
    startsAt,
    startsAtApproximate: false,
    status: limitReached ? 'rate-limited' : 'ok',
    awaitingUpdate: false,
  }
}

/**
 * 解析用量响应。
 * @param body - `wham/usage` 的 JSON。
 * @returns 周期窗口、余额与说明。
 * @throws AccountQueryError - 一个窗口和余额都读不到（接口已改版）。
 */
export function parseCodexUsage(body: unknown): { windows: AccountWindow[]; balances: AccountBalance[]; note: string } {
  const record = asRecord(body)
  const rateLimit = asRecord(record['rate_limit'])
  const limitReached = booleanOf(rateLimit['limit_reached']) === true
  const windows: AccountWindow[] = []
  for (const slot of ['primary_window', 'secondary_window']) {
    const window = windowOf(rateLimit[slot], '', limitReached)
    if (window !== null) windows.push(window)
  }

  // 代码评审是另一把独立的锁，槽位结构与主限流相同：非空才展示。
  const review = asRecord(record['code_review_rate_limit'])
  const reviewReached = booleanOf(review['limit_reached']) === true
  for (const slot of ['primary_window', 'secondary_window']) {
    const window = windowOf(review[slot], '代码评审 · ', reviewReached)
    if (window !== null) windows.push(window)
  }

  const credits = asRecord(record['credits'])
  const unlimited = booleanOf(credits['unlimited']) === true
  const hasCredits = booleanOf(credits['has_credits']) === true
  const balance = numberOf(credits['balance'])
  const balances: AccountBalance[] = hasCredits && balance !== null && !unlimited
    ? [{
        currency: CURRENCY,
        available: balance,
        toppedUp: null,
        granted: balance,
        usable: null,
        keyLimit: null,
        keyLimitRemaining: null,
        negative: balance < 0,
      }]
    : []

  if (windows.length === 0 && balances.length === 0) {
    throw new AccountQueryError('malformed', '响应里没有可识别的限流窗口（接口可能已变更）')
  }

  const notes: string[] = []
  const planType = typeof record['plan_type'] === 'string' ? record['plan_type'] : null
  if (planType !== null) notes.push(`套餐：${planType}`)
  if (unlimited) notes.push('额度不限量')
  const overage = booleanOf(credits['overage_limit_reached']) === true
  if (overage) notes.push('附加额度已用完')
  const resets = asRecord(record['rate_limit_reset_credits'])
  const resetCredits = numberOf(resets['available_count'])
  if (resetCredits !== null && resetCredits > 0) {
    notes.push(`可用的额度重置次数：${resetCredits}（在 ChatGPT 里手动重置可立即恢复额度）`)
  }
  notes.push('订阅额度按窗口滑动计算，与 token 用量不成正比；本卡片的百分比取自订阅接口，不参与本机用量统计。')
  return { windows, balances, note: notes.join(' ') }
}

/** OpenAI Codex 订阅额度适配器。 */
export const codexUsageAdapter: AccountAdapter = {
  id: 'codex-usage',
  defaultBaseUrl: CODEX_USAGE_BASE,
  // 限流接口挂在 chatgpt.com 上；改址没有意义（也不接受区域变体）。
  allowsBaseUrlOverride: false,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const body = await getJson({
      url: `${base}${CODEX_USAGE_PATH}`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      // 该接口要求 Bearer，裸令牌会 401；`getJson` 已经是 Bearer 形态。
      classifyFailure: classifyFailure,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    const parsed = parseCodexUsage(body)
    return { windows: parsed.windows, balances: parsed.balances, note: parsed.note }
  },
}

/**
 * 把该端点的失败语义翻成中文分类。
 * @param status - HTTP 状态码。
 * @param body - 响应文本（不进入消息）。
 * @returns 分类结果；不认得时 undefined（用默认映射）。
 */
function classifyFailure(status: number, body: string): AccountQueryError | undefined {
  if (status === 401) {
    return new AccountQueryError('auth', 'Codex 授权已失效：请重新执行 Codex 登录（令牌过期或已被撤销）', status)
  }
  // 地区限制会以 403 返回，且必须经由本机代理出网——这是该接口最常见的失败。
  if (status === 403 && body.includes('unsupported_country_region_territory')) {
    return new AccountQueryError('forbidden', '当前出口 IP 的地区不被 ChatGPT 支持：请确认代理已开启（chatgpt.com 必须走代理）', status)
  }
  return undefined
}
