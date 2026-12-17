/**
 * Cline 账户（ClinePass 订阅窗口 + Cline Credits 余额）。
 *
 * 四个端点（2026-10-13 / 2026-10-17 本机真实账号实测，均为 Bearer 鉴权）：
 *
 * ```text
 * GET /api/v1/users/me                        → {"data":{"id":"usr-…",…},"success":true}
 * GET /api/v1/users/{id}/balance              → {"data":{"userId":"usr-…","balance":-213825},"success":true}
 * GET /api/v1/users/{id}/usages               → {"data":{"items":[{…}]},"success":true}
 * GET /api/v1/users/me/plan                   → 套餐、计费周期、已排定的取消时间
 * GET /api/v1/users/me/plan/usage-limits      → 三个周期窗口的已用百分比 + 重置时间
 * ```
 *
 * 五处必须记住的口径（都踩过）：
 *
 *  1. **余额单位是微美元**：`balance: -213825` 即 −$0.213825。接口自己的 402 文案印的是
 *     `Cline Credits balance is $-0.21`，两者对得上。`usages[].costUsd` 与 `creditsUsed` 同单位。
 *  2. **`costUsd` 是参考价值，`creditsUsed` 才是扣费**：订阅内的 `cline-pass/*` 调用
 *     `creditsUsed` 恒为 0，而同一行的 `costUsd` 仍有值（实测一次 238K token 的调用记为
 *     3,645,300 微美元）。把 `costUsd` 当成扣费会把订阅用量报成真金白银的支出，
 *     所以这里**只**用 `creditsUsed` 求和当「实际扣费」，`costUsd` 单独标为参考价值。
 *     同理 `gatewayCost` 是上游网关的成本指标，也不是对用户的扣费。
 *  3. **周期额度端点在 `me/plan/` 前缀下**（2026-10-17 修正）：`/users/{id}/usage-limits`、
 *     `/users/{id}/subscription|plan|quotas|limits` 一律 404；真端点是
 *     `/users/me/plan/usage-limits`。这条曾把本适配器误判成「订阅额度无公开查询接口」，
 *     结果是卡片上缺了三条周期条——所以这里改为**真去查**，读不到才如实说明。
 *  4. **`percentUsed` 是「已用」不是「剩余」**：与 OpenCode Go 的 `percent` 同向。渲染层按
 *     `percentRemaining = 100 - percentUsed` 展示，换算只在这里做一次。
 *     另外 `five_hour` 窗口刚重置时**可以不带 `resetsAt`**（字段缺席，不是 0）——缺席即 null，
 *     不自造重置时间。
 *  5. **余额与用户 id 分两次请求**：额度接口要真实 `usr-…` id，`/users/me/balance` 实测 400，
 *     所以先取 id 再查余额；两跳都在同一个 `timeoutMs` 内完成。
 *
 * @module dsh-szg-token-report/accounts/adapters/cline
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, getJson, numberOf, percentOf, stringOfValue, timeOf } from '../http.ts'
import type { AccountBalance, AccountBillingCycle, AccountWindow, AccountWindowKind } from '../../protocol.ts'

/** Cline API 基址（额度与控制面同站）。 */
export const CLINE_API_BASE = 'https://api.cline.bot'
/** 微美元 → 美元。 */
const MICRO = 1_000_000
/** 币种：Cline Credits 与 ClinePass 都以美元计价。 */
const CURRENCY = 'USD'
/** `cline-pass/*` 是订阅专属 id；不以此开头的调用走按量扣费。 */
const PASS_PREFIX = 'cline-pass/'

/** 周期键 → （周期身份, 展示名）。三者是三把独立的锁，绝不合并。 */
const WINDOW_KEYS: Array<[string, AccountWindowKind, string]> = [
  ['five_hour', 'rolling', '滚动（5 小时）'],
  ['weekly', 'weekly', '每周'],
  ['monthly', 'monthly', '每月'],
]

/** 已解析的套餐信息（来自 `/users/me/plan`）。 */
export interface ClinePlan {
  /** 套餐展示名（如 `Cline Pass (Monthly)`）；读不到为 null。 */
  planName: string | null
  /** 计费周期（`Monthly` / `Annual`）；读不到为 null。 */
  interval: string | null
  /** 本计费周期开始时间（epoch 毫秒）；读不到为 null。 */
  periodStart: number | null
  /** 本计费周期结束时间（epoch 毫秒）；读不到为 null。 */
  periodEnd: number | null
  /** 已排定的取消生效时间（epoch 毫秒）；没有排定取消时为 null。 */
  cancelAt: number | null
  /** 套餐当前是否生效。 */
  active: boolean
}

/**
 * 最近活动的汇总（来自 `/users/{id}/usages` 的一页记录）。
 *
 * 存在的意义是让「订阅到底有没有在承担」有个可核对的数字，而不是靠通道标签断言。
 */
export interface ClineActivity {
  /** 本页记录条数（接口只返回最近若干条，不代表全部历史）。 */
  calls: number
  /** 实际扣费（美元）：`creditsUsed` 之和；订阅内的调用恒为 0。 */
  charged: number
  /** 参考价值（美元）：`costUsd` 之和；**不是**扣费。 */
  reference: number
  /** 由订阅承担（`creditsUsed` 为 0）的条数。 */
  covered: number
  /** 其中**不属于** `cline-pass/*` 的条数——这些走按量扣费，是通道计费口径的风险面。 */
  metered: number
}

/**
 * 读 `/users/me` 里的账号 id。
 * @param body - 响应体。
 * @returns `usr-…` 形式的账号 id。
 * @throws AccountQueryError - 结构里没有 id（接口已变更）。
 */
export function parseClineUser(body: unknown): string {
  const data = asRecord(asRecord(body)['data'])
  const id = stringOfValue(data['id'])
  if (id === null) {
    throw new AccountQueryError('malformed', 'Cline 用户信息里没有账号 id（接口可能已变更）')
  }
  return id
}

/**
 * 读 `/users/{id}/balance` 里的余额（微美元整数，可负）。
 * @param body - 响应体。
 * @returns 微美元余额。
 * @throws AccountQueryError - 结构里没有 balance（接口已变更）。
 */
export function parseClineBalance(body: unknown): number {
  const data = asRecord(asRecord(body)['data'])
  const balance = numberOf(data['balance'])
  if (balance === null) {
    throw new AccountQueryError('malformed', 'Cline 余额响应里没有 balance 字段（接口可能已变更）')
  }
  return balance
}

/**
 * 解析 `/users/me/plan`。
 *
 * **不抛错**：套餐信息是加分项（余额与周期窗口才是主体），接口改版不该让整张卡失效。
 * @param body - 响应体。
 * @returns 套餐信息；字段缺失的项为 null。
 */
export function parseClinePlan(body: unknown): ClinePlan {
  const data = asRecord(asRecord(body)['data'])
  const plan = asRecord(data['plan'])
  return {
    planName: stringOfValue(plan['displayName']) ?? stringOfValue(plan['name']),
    interval: stringOfValue(plan['interval']),
    periodStart: timeOf(data['currentPeriodStart']),
    periodEnd: timeOf(data['currentPeriodEnd']),
    // `cancelAt` 与 `canceledAt` 同时出现才是「已排定取消」；只有 canceledAt 说明取消又被撤回了。
    cancelAt: stringOfValue(data['canceledAt']) === null ? null : timeOf(data['cancelAt']),
    active: plan['isActive'] === true,
  }
}

/**
 * 解析 `/users/me/plan/usage-limits`。
 *
 * 注意：**不把 `/plan` 的账单周期起点贴到「每月」窗口上**。两个接口是两套口径
 * （2026-10-31 实测：账单周期到 11-13 14:42，而月度额度窗口在 11-12 15:00 重置，差约 23 小时）；
 * 混用会让周期行出现「起点来自账单、终点来自额度窗口」的拼接区间。账单周期由
 * {@link billingCycleOf} 单独承载，窗口起点统一由展示层按窗口长推导（并标「约」）。
 * @param body - 响应体。
 * @param now - 当前时间（epoch 毫秒），用于判定重置是否已过。
 * @returns 周期窗口列表（滚动 → 每周 → 每月）；一条都认不出时为空数组。
 */
export function parseClineUsageLimits(body: unknown, now = Date.now()): AccountWindow[] {
  const data = asRecord(asRecord(body)['data'])
  const limits = data['limits']
  if (!Array.isArray(limits)) return []
  // 按 type 建索引：供应商没保证顺序，也不保证三个都在。
  const byType = new Map<string, Record<string, unknown>>()
  for (const raw of limits) {
    const record = asRecord(raw)
    const type = stringOfValue(record['type'])
    if (type !== null) byType.set(type, record)
  }
  const windows: AccountWindow[] = []
  for (const [type, kind, label] of WINDOW_KEYS) {
    const record = byType.get(type)
    if (record === undefined) continue
    const percentUsed = percentOf(record['percentUsed'])
    if (percentUsed === null) continue
    const resetsAt = timeOf(record['resetsAt'])
    windows.push({
      kind,
      label,
      percentUsed,
      percentRemaining: 100 - percentUsed,
      // 该接口只给百分比：金额字段显式置 null（不能省略，否则渲染成「已用 — / —」）。
      usedAmount: null,
      totalAmount: null,
      remainingAmount: null,
      unit: null,
      resetsAt,
      resetInSec: null,
      // 起点：接口没给窗口起点，由展示层按窗口长推导（月度标「约」）；账单周期见 billingCycle。
      startsAt: null,
      startsAtApproximate: false,
      status: percentUsed >= 100 ? 'rate-limited' : 'ok',
      // 重置时间已过但供应商还没给出新数据：如实标注，不自行恢复成满额。
      awaitingUpdate: resetsAt !== null && resetsAt <= now,
    })
  }
  return windows
}

/**
 * 从 `/users/me/plan` 里取套餐计费周期（供应商明确给了起止才算）。
 *
 * 与三条额度窗口是**两个口径**：套餐按月计费（10-13 → 11-13），窗口按 5 小时 / 周 / 月滚动。
 * 卡片的「套餐剩 X」只认这里；起止缺一或倒挂就返回 null（不推算）。
 * @param plan - 已解析的套餐信息；可为 null。
 * @returns 计费周期；不可得时 null。
 */
export function billingCycleOf(plan: ClinePlan | null): AccountBillingCycle | null {
  if (plan === null || plan.periodStart === null || plan.periodEnd === null) return null
  if (!(plan.periodEnd > plan.periodStart)) return null
  return { start: plan.periodStart, end: plan.periodEnd, label: plan.planName }
}

/**
 * 汇总 `/users/{id}/usages` 的一页记录。
 * @param body - 响应体。
 * @returns 活动摘要；记录为空或结构不符时返回 null（不是错误：新账号本来就没记录）。
 */
export function summarizeClineUsages(body: unknown): ClineActivity | null {
  const items = asRecord(asRecord(body)['data'])['items']
  if (!Array.isArray(items) || items.length === 0) return null
  let charged = 0
  let reference = 0
  let covered = 0
  let metered = 0
  for (const raw of items) {
    const item = asRecord(raw)
    const used = numberOf(item['creditsUsed'])
    const cost = numberOf(item['costUsd'])
    if (used !== null) {
      charged += used
      if (used === 0) covered += 1
    }
    if (cost !== null) reference += cost
    const model = stringOfValue(item['aiModelName']) ?? ''
    if (!model.startsWith(PASS_PREFIX)) metered += 1
  }
  return {
    calls: items.length,
    charged: charged / MICRO,
    reference: reference / MICRO,
    covered,
    metered,
  }
}

/**
 * 金额文本：订阅用量常见到小数点后四位，故小额保留精度。
 * @param amount - 美元金额。
 * @returns 形如 `$0.5330` / `$12.35` 的文本。
 */
function usd(amount: number): string {
  if (amount === 0) return '$0'
  const rounded = Math.abs(amount) >= 1 ? amount.toFixed(2) : amount.toFixed(4)
  return `$${rounded}`
}

/**
 * 日期文本（本地时区，形如 `2026-11-13`）。
 * @param epochMs - epoch 毫秒。
 * @returns 日期文本。
 */
function day(epochMs: number): string {
  const date = new Date(epochMs)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const dayOfMonth = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${dayOfMonth}`
}

/**
 * 拼装卡片口径说明。
 * @param available - 余额（美元）。
 * @param activity - 活动摘要；取不到时为 null。
 * @param plan - 套餐信息；取不到时为 null。
 * @param quotaFailure - 周期额度查询失败的文案；成功时为 null。
 * @returns 可直接展示的说明文本。
 */
export function clineNote(
  available: number,
  activity: ClineActivity | null,
  plan: ClinePlan | null = null,
  quotaFailure: string | null = null,
): string {
  const parts: string[] = []
  parts.push(available < 0
    ? `Cline Credits 已欠费（${usd(available)}）：上游按量模型会被拒（HTTP 402 insufficient_credits），订阅内的 cline-pass/* 模型不受影响。`
    : 'Cline Credits 由上游按量模型消耗；订阅内的 cline-pass/* 调用在服务端记为 creditsUsed 0，不扣这笔余额。')
  if (plan !== null) {
    const name = plan.planName ?? 'ClinePass'
    // displayName 常常已经带周期（`Cline Pass (Monthly)`），再拼一次就成了「(Monthly)（Monthly）」。
    const interval = plan.interval === null || name.includes(plan.interval) ? '' : `（${plan.interval}）`
    // 计费周期已由 `billingCycleOf` 落成结构化字段，说明里不再重复抄日期。
    parts.push(`套餐：${name}${interval}${plan.active ? '' : ' · 未生效'}。`)
    if (plan.cancelAt !== null) {
      parts.push(`订阅已排定取消，将于 ${day(plan.cancelAt)} 到期失效（到期前额度照常可用）。`)
    }
  }
  if (quotaFailure !== null) {
    parts.push(`订阅周期额度读取失败：${quotaFailure}。这只影响三条周期条，余额与最近活动照常。`)
  } else {
    parts.push('滚动（5 小时）/ 每周 / 每月是三把独立的锁，同时约束同一批请求，逐条展示、绝不相加。')
  }
  if (activity !== null) {
    parts.push(`最近 ${activity.calls} 次调用（接口只返回最近若干条）：订阅承担 ${activity.covered} 次 · 实际扣费 ${usd(activity.charged)} · 参考价值 ${usd(activity.reference)}。`)
    if (activity.metered > 0) {
      parts.push(`其中 ${activity.metered} 次不是 cline-pass/* 系列，属于按量扣费；而报表把 cline 通道整体记为订阅（边际成本 0），这类调用变多时请把该通道改回按量，否则会少算支出。`)
    }
  }
  return parts.join(' ')
}

/**
 * 组装余额行。
 * @param available - 余额（美元）。
 * @returns 一条余额；`negative` 由数值本身决定，不做夹取。
 */
export function clineBalance(available: number): AccountBalance {
  return {
    currency: CURRENCY,
    available,
    toppedUp: null,
    granted: null,
    usable: null,
    keyLimit: null,
    keyLimitRemaining: null,
    negative: available < 0,
  }
}

/** Cline 账户适配器（周期窗口 + 余额 + 最近活动）。 */
export const clineCreditsAdapter: AccountAdapter = {
  id: 'cline-credits',
  defaultBaseUrl: CLINE_API_BASE,
  allowsBaseUrlOverride: false,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const shared = {
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      classifyFailure: classifyFailure,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    }
    const userId = parseClineUser(await getJson({ url: `${base}/api/v1/users/me`, ...shared }))
    const raw = parseClineBalance(await getJson({
      url: `${base}/api/v1/users/${encodeURIComponent(userId)}/balance`,
      ...shared,
    }))
    // 下面三块都是加分项：任何一块读不到都不该把整张卡变成查询失败
    // （余额是主体，活动与套餐只是解释性信息；周期条失败会在说明里点名）。
    let activity: ClineActivity | null = null
    try {
      activity = summarizeClineUsages(await getJson({
        url: `${base}/api/v1/users/${encodeURIComponent(userId)}/usages`,
        ...shared,
      }))
    } catch {
      activity = null
    }
    let plan: ClinePlan | null = null
    try {
      plan = parseClinePlan(await getJson({ url: `${base}/api/v1/users/me/plan`, ...shared }))
    } catch {
      plan = null
    }
    let windows: AccountWindow[] = []
    let quotaFailure: string | null = null
    try {
      windows = parseClineUsageLimits(await getJson({
        url: `${base}/api/v1/users/me/plan/usage-limits`,
        ...shared,
      }))
      // 200 但结构变了：说清楚是「读不出」，不要静默变成一张没有周期条的卡。
      if (windows.length === 0) quotaFailure = '响应里没有可识别的周期（接口可能已变更）'
    } catch (error) {
      quotaFailure = error instanceof AccountQueryError ? error.message : '查询失败'
    }
    const available = raw / MICRO
    return {
      ...windows.length === 0 ? {} : { windows },
      balances: [clineBalance(available)],
      billingCycle: billingCycleOf(plan),
      note: clineNote(available, activity, plan, quotaFailure),
    }
  },
}

/**
 * 把该端点的失败语义翻成中文分类。
 * @param status - HTTP 状态码。
 * @param body - 响应文本（只用于判断关键词，不进入消息）。
 * @returns 分类结果；不认得时 undefined（用默认映射）。
 */
function classifyFailure(status: number, body: string): AccountQueryError | undefined {
  if (status === 401) {
    return new AccountQueryError('auth', 'Cline 凭据无效或已被吊销（HTTP 401），请在控制台重新签发 API Key', status)
  }
  if (status === 404) {
    return new AccountQueryError('malformed', 'Cline 账户接口不存在（接口可能已变更）', status)
  }
  const text = body.toLowerCase()
  if (status === 403 && text.includes('request not allowed')) {
    return new AccountQueryError('entitlement', '当前账号没有该 Cline 套餐（HTTP 403）', status)
  }
  return undefined
}
