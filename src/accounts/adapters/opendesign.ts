/**
 * OpenDesign Cloud（AMR）订阅窗口与钱包余额。
 *
 * 端点就是**控制台自己用的那几条**（2026-10-14 在控制台页面上、2026-10-21 用设备登录
 * 控制密钥各一手实测一次，响应体已存进 `tests/fixtures/real-payloads.json`）：
 *
 * ```http
 * GET {base}/api/v1/workspaces/current
 * → { workspaceId, workspaceType, personalMembershipTier, role, … }
 * GET {base}/api/v1/workspaces/{workspaceId}/billing/preflight        ← 控制密钥也认（首选）
 * → { balanceUsd, codingPlan: { eligible, tier, windows: [{ durationSeconds, resetMode,
 *      usedCredits, limitCredits, remainingCredits, windowStart, resetsAt }] } }
 * GET {base}/api/v1/workspaces/{workspaceId}/billing/coding-plan-usage ← 只认控制台会话（兜底）
 * → { eligible, tier, windows: [ … ] }
 * GET {base}/api/v1/billing/summary?timeZone=<IANA>
 * → { balanceUsd, creditsPerUsd, balances: {…}, membershipTier, subscriptionStatus,
 *     subscriptionCurrentPeriodStart/End, totalRechargedUsd, totalConsumedUsd, usageCount }
 * ```
 *
 * ## 凭据（2026-10-21 更正：控制密钥能读窗口）
 *  - **设备登录控制密钥** `vela_ctrl_…`（首选）：走 `Authorization: Bearer`；用 OpenDesign 的
 *    device authorization 流程取（POST `/api/v1/cli/device-authorizations` → 浏览器里批准 →
 *    POST `…/{deviceId}/token` 拿到 controlKey + runtimeKey），**不像会话 Cookie 那样 7 天过期**；
 *  - **控制台会话 Cookie**（兜底）：走 `cookie` 头，`coding-plan-usage` 只认这种身份；
 *  - 两种身份都读不出窗口时，卡片照样给钱包并写明缺口，而不是整张卡判失败。
 *
 * ## runtime key 必须当场拒绝
 * 官方 spec（`specs/current/amr-wallet-balance-vela-handoff.md`）写明：钱包/账单读接口
 * **必须拒绝 runtime key**（"Runtime keys remain rejected"）。`sk-amr-…` 正是运行时密钥，
 * 拿它去打接口只会得到 401——用户看到「无查询权限」会以为是自己没配好。因此这里在**发请求之前**
 * 就给出可执行的说明（换控制密钥或控制台会话），而不是把 401 原样抛回去。
 *
 * ## 口径（三条硬约束）
 *  1. **窗口只按 `durationSeconds` 认周期**，不按槽位名猜；供应商只给秒数，名字由本地映射；
 *  2. **credits 兑美元只在拿到 `creditsPerUsd` 时折算**，折算了就在说明里写明汇率，
 *     拿不到汇率就原样报 credits——绝不自己假定 10000:1；
 *  3. **钱包余额与 Design Plan 额度是两个口径，绝不相加**：前者是「套餐用尽后按量付费」的钱包，
 *     后者是套餐自带的窗口额度。累计值（totalConsumedUsd）只进说明文字，**不进余额字段**。
 *
 * @module dsh-szg-token-report/accounts/adapters/opendesign
 */

import type { AccountBalance, AccountBillingCycle, AccountWindow, AccountWindowKind } from '../../protocol.ts'
import { asRecord, numberOf, requestJson, stringOfValue, timeOf } from '../http.ts'
import { AccountQueryError, type AccountAdapter, type AccountQueryContext, type AccountQueryResult } from '../types.ts'

/** 控制台与账单接口的固定基址（改址没有意义：这是控制台会话/控制密钥的接口）。 */
export const OPEN_DESIGN_BASE = 'https://amr-api.open-design.ai'

/** 控制台来源标记：这两条头是**测量出来的**（控制台页面对该接口发的请求就带它们）。 */
const CONSOLE_ORIGIN = 'https://open-design.ai'
/** 控制台看板的 Referer（与 Origin 配对，来源是控制台自己而非任意第三方）。 */
const CONSOLE_REFERER = `${CONSOLE_ORIGIN}/cloud/dashboard`

/** 已知窗口长度 → 周期身份与展示名（顺序即展示顺序）。 */
const WINDOW_KINDS: Array<{ seconds: number; kind: AccountWindowKind; label: string }> = [
  { seconds: 18_000, kind: 'rolling', label: '5 小时' },
  { seconds: 86_400, kind: 'daily', label: '每日' },
  { seconds: 604_800, kind: 'weekly', label: '7 天' },
  { seconds: 2_592_000, kind: 'monthly', label: '每月' },
]

/** 凭据形态。 */
export type OpenDesignCredentialKind =
  /** 推理用 runtime key（`sk-amr-…`）：账单接口不接受它。 */
  | 'runtime'
  /** 控制台会话 Cookie（`name=value; …`）。 */
  | 'cookie'
  /** 设备登录控制密钥。 */
  | 'control'

/**
 * 判断凭据形态（**按内容**，因为适配器只拿到一个字符串）。
 *
 * 判据刻意简单可复核：`sk-amr-` 前缀是运行时空钥的官方形状；出现 `=` 且不带空白前缀
 * 就当 Cookie；其余当控制密钥。判错不会造成误报——错的那条路会得到 401，卡片会如实显示
 * 「无查询权限」，而不是显示一个假数字。
 * @param credential - 凭据值。
 * @returns 形态。
 */
export function credentialKind(credential: string): OpenDesignCredentialKind {
  const value = credential.trim()
  if (value.startsWith('sk-amr-') || value.startsWith('sk-')) return 'runtime'
  return value.includes('=') ? 'cookie' : 'control'
}

/**
 * 本地时区名（IANA）。
 * @returns 形如 `Asia/Hong_Kong`；拿不到时返回 `UTC`。
 */
export function localTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone.length > 0 ? zone : 'UTC'
  } catch {
    return 'UTC'
  }
}

/**
 * 窗口长度 → 周期身份与展示名。
 * @param seconds - 窗口长度（秒）。
 * @returns 周期身份与名字；未知长度给 `每日` 之外的兜底名。
 */
function windowKindOf(seconds: number): { kind: AccountWindowKind; label: string } {
  const hit = WINDOW_KINDS.find(item => item.seconds === seconds)
  if (hit !== undefined) return { kind: hit.kind, label: hit.label }
  const hours = Math.round(seconds / 3600)
  const label = hours >= 24 ? `${Math.round(hours / 24)} 天窗口` : `${hours} 小时窗口`
  // 未知长度一律归到 `daily` 之外的自定义身份：宁可标签朴素，也不要错报成某个已知周期。
  return { kind: 'rolling', label }
}

/**
 * 解析一个额度窗口。
 * @param raw - 供应商给的窗口对象。
 * @param now - 当前时间（判定重置是否已过）。
 * @returns 周期窗口；关键字段缺失时为 null。
 */
function windowOf(raw: unknown, now: number): AccountWindow | null {
  const record = asRecord(raw)
  const seconds = numberOf(record['durationSeconds'])
  const limit = numberOf(record['limitCredits'])
  const used = numberOf(record['usedCredits'])
  const remaining = numberOf(record['remainingCredits'])
  if (seconds === null || limit === null || used === null || remaining === null) return null
  const { kind, label } = windowKindOf(seconds)
  const percentUsed = limit > 0 ? Math.min(100, Math.max(0, Math.round((used / limit) * 1000) / 10)) : null
  const resetsAt = timeOf(record['resetsAt'])
  // 供应商直接下发窗口起点（`windowStart`）：能拿到就是精确值，不用按窗口长倒推。
  const windowStart = timeOf(record['windowStart'])
  return {
    kind,
    label,
    percentUsed,
    percentRemaining: percentUsed === null ? null : Math.round((100 - percentUsed) * 10) / 10,
    usedAmount: used,
    totalAmount: limit,
    remainingAmount: remaining,
    // 单位先用 credits：是否折算成美元由调用方按「有没有拿到汇率」决定（见 query）。
    unit: 'credits',
    resetsAt,
    resetInSec: null,
    startsAt: windowStart,
    startsAtApproximate: false,
    status: remaining <= 0 ? 'rate-limited' : 'ok',
    awaitingUpdate: resetsAt !== null && resetsAt <= now,
  }
}

/**
 * 解析 Design Plan 窗口响应（两种形状共用一套解析）。
 *
 * - `/billing/coding-plan-usage`：`eligible` / `tier` / `windows` 在顶层（会话 Cookie 时代的老接口）；
 * - `/billing/preflight`：同样的三样收在 `codingPlan` 里，且**控制密钥也认**（2026-10-21 一手实测）。
 *
 * @param body - 上述任一接口的 JSON。
 * @param now - 当前时间。
 * @returns 窗口列表与一句说明（没有权益时窗口为空且说明写明原因）。
 * @throws AccountQueryError - 结构不是预期形状。
 */
export function parseCodingPlanUsage(body: unknown, now = Date.now()): { windows: AccountWindow[]; note: string | null } {
  const record = asRecord(body)
  // preflight 的家族形状：顶层带 `codingPlan` 键（哪怕值是 null），窗口本身在它里面。
  const preflightShape = Object.prototype.hasOwnProperty.call(record, 'codingPlan')
  const nested = asRecord(record['codingPlan'])
  if (preflightShape && Object.keys(nested).length === 0) {
    return { windows: [], note: '预检里没有 Design Plan 套餐（codingPlan 为空）：额度只来自套餐模型额度或钱包' }
  }
  const plan = preflightShape ? nested : record
  const workspaceId = stringOfValue(record['workspaceId']) || stringOfValue(plan['workspaceId'])
  if (workspaceId === '') throw new AccountQueryError('malformed', '响应里没有 workspaceId（控制台接口可能已变更）')
  const rawWindows = Array.isArray(plan['windows']) ? plan['windows'] : null
  if (rawWindows === null) throw new AccountQueryError('malformed', '响应里没有 windows 数组（控制台接口可能已变更）')
  const windows: AccountWindow[] = []
  for (const item of rawWindows) {
    const window = windowOf(item, now)
    if (window !== null) windows.push(window)
  }
  if (plan['eligible'] === false) {
    return { windows, note: '该账号没有 Design Plan 权益（eligible=false）：额度只来自套餐模型额度或钱包' }
  }
  return { windows, note: null }
}

/** 账单摘要里可用于说明文字的事实（都来自供应商，不做推断）。 */
export interface OpenDesignBillingFacts {
  /** 钱包余额（美元，字符串转数）。 */
  balanceUsd: number | null
  /** credits → 美元 的汇率（`creditsPerUsd`）。 */
  creditsPerUsd: number | null
  /** 钱包可用 credits。 */
  totalAvailableCredits: number | null
  /** 套餐档位（`plus` / `pro` / `go` …）。 */
  tier: string | null
  /** 订阅状态（`active` …）。 */
  subscriptionStatus: string | null
  /** 当前计费周期起点（epoch 毫秒）。 */
  periodStart: number | null
  /** 当前计费周期终点（epoch 毫秒）。 */
  periodEnd: number | null
  /** 累计消耗（美元，仅进说明）。 */
  totalConsumedUsd: number | null
  /** 累计充值（美元，仅进说明）。 */
  totalRechargedUsd: number | null
  /** 调用次数（供应商口径）。 */
  usageCount: number | null
  /** 供应商给出的更新时间（epoch 毫秒）。 */
  updatedAt: number | null
}

/**
 * 解析账单摘要响应。
 * @param body - `/api/v1/billing/summary` 的 JSON。
 * @returns 事实集合（缺字段一律 null，不做默认值填充）。
 */
export function parseBillingSummary(body: unknown): OpenDesignBillingFacts {
  const record = asRecord(body)
  const balances = asRecord(record['balances'])
  return {
    balanceUsd: numberOf(record['balanceUsd']),
    creditsPerUsd: numberOf(record['creditsPerUsd']),
    totalAvailableCredits: numberOf(balances['totalAvailableCredits']),
    tier: stringOfValue(record['membershipTier']) || null,
    subscriptionStatus: stringOfValue(record['subscriptionStatus']) || null,
    periodStart: timeOf(record['subscriptionCurrentPeriodStart']),
    periodEnd: timeOf(record['subscriptionCurrentPeriodEnd']),
    totalConsumedUsd: numberOf(record['totalConsumedUsd']),
    totalRechargedUsd: numberOf(record['totalRechargedUsd']),
    usageCount: numberOf(record['usageCount']),
    updatedAt: timeOf(record['updatedAt']),
  }
}

/**
 * 把 credits 折算成美元。
 *
 * 只在**供应商给了汇率**时折算；拿不到汇率就原样返回 credits（并在说明里注明未折算）。
 * @param credits - credits 数量。
 * @param creditsPerUsd - 汇率（每 1 美元多少 credits）。
 * @returns `{ value, unit }`。
 */
export function convertCredits(credits: number, creditsPerUsd: number | null): { value: number; unit: string } {
  if (creditsPerUsd === null || creditsPerUsd <= 0) return { value: credits, unit: 'credits' }
  return { value: credits / creditsPerUsd, unit: 'USD' }
}

/**
 * 把窗口数字换成展示单位（就地返回新窗口，不改原对象）。
 * @param window - 原始窗口（单位 credits）。
 * @param creditsPerUsd - 汇率；null = 不折算。
 * @returns 展示用窗口。
 */
function asDisplayWindow(window: AccountWindow, creditsPerUsd: number | null): AccountWindow {
  if (creditsPerUsd === null || creditsPerUsd <= 0) return window
  const used = convertCredits(window.usedAmount ?? 0, creditsPerUsd)
  const total = convertCredits(window.totalAmount ?? 0, creditsPerUsd)
  const remaining = convertCredits(window.remainingAmount ?? 0, creditsPerUsd)
  return {
    ...window,
    usedAmount: Math.round(used.value * 10_000) / 10_000,
    totalAmount: Math.round(total.value * 10_000) / 10_000,
    remainingAmount: Math.round(remaining.value * 10_000) / 10_000,
    unit: used.unit,
  }
}

/**
 * 余额行：钱包余额（美元）。
 *
 * `usable` 刻意留 null：钱包为 0 不代表「不能用」——Design Plan 额度还在时照样能调，
 * 只有供应商明确说「不可用」时才该这么标。
 *
 * 导出是为了让零依赖自检能把它送进「每个字段都必须显式存在」的契约断言里
 * （漏写一个键在类型检查缺席时只能靠逐字段点名发现）。
 * @param facts - 账单事实。
 * @returns 余额行；没有余额字段时为 null。
 */
export function balanceOf(facts: OpenDesignBillingFacts): AccountBalance | null {
  if (facts.balanceUsd === null) return null
  return {
    currency: 'USD',
    available: facts.balanceUsd,
    toppedUp: null,
    granted: null,
    usable: null,
    keyLimit: null,
    keyLimitRemaining: null,
    negative: facts.balanceUsd < 0,
  }
}

/**
 * 从账单摘要里取套餐计费周期（供应商明确给了起止才算）。
 *
 * 这是「套餐买到哪天」，与 Design Plan 的 7 天额度窗口是两件事：PLUS 套餐按月计费，
 * 窗口按 7 天滚动，两者长度不同。不推算：起止缺一或倒挂就返回 null。
 * @param facts - 账单事实（可为 null）。
 * @returns 计费周期；不可得时 null。
 */
export function billingCycleOf(facts: OpenDesignBillingFacts | null): AccountBillingCycle | null {
  if (facts === null || facts.periodStart === null || facts.periodEnd === null) return null
  if (!(facts.periodEnd > facts.periodStart)) return null
  return {
    start: facts.periodStart,
    end: facts.periodEnd,
    label: facts.tier === null ? null : `${facts.tier.toUpperCase()} 套餐`,
  }
}

/**
 * 组装说明文字（口径、周期、累计值都在这里，不去污染数字字段）。
 *
 * 计费周期不再写进说明：它已经由 {@link billingCycleOf} 落成结构化字段，卡片与工具各自展示一次，
 * 说明里再抄一遍就是同一个日期出现两处。
 * @param facts - 账单事实。
 * @param windows - 已折算的窗口（用于标注折算汇率）。
 * @returns 说明或 null。
 */
function noteOf(facts: OpenDesignBillingFacts, windows: AccountWindow[]): string | null {
  const parts: string[] = []
  if (facts.tier !== null) {
    parts.push(`${facts.tier.toUpperCase()} 套餐${facts.subscriptionStatus === null ? '' : `（${facts.subscriptionStatus}）`}`)
  }
  if (facts.totalConsumedUsd !== null) {
    const bits: string[] = []
    if (facts.totalRechargedUsd !== null) bits.push(`累计充值 $${facts.totalRechargedUsd.toFixed(4)}`)
    if (facts.usageCount !== null) bits.push(`${facts.usageCount} 次调用`)
    parts.push(`供应商口径累计消耗 $${facts.totalConsumedUsd.toFixed(4)}${bits.length > 0 ? `（${bits.join(' · ')} 为累计值，不是余额）` : ''}`)
  }
  if (facts.creditsPerUsd !== null && windows.some(window => window.unit === 'USD')) {
    parts.push(`窗口金额由 credits 折算：${facts.creditsPerUsd} credits = $1`)
  }
  parts.push('Design Plan 窗口额度与钱包余额是两个口径，不相加')
  return parts.length > 0 ? parts.join('；') : null
}

/**
 * 把失败语义翻成中文分类。
 *
 * 401 与 403 在控制台接口上含义不同，必须分开说：401 = 会话/密钥失效（Cookie 要重贴），
 * 403 = 这个凭据形态没有该权限（多半是用错凭据类型）。
 * @param status - HTTP 状态码。
 * @param body - 响应文本（只判关键词，不进入消息）。
 * @returns 分类；不认得时 undefined（用默认映射）。
 */
function classifyFailure(status: number, body: string): AccountQueryError | undefined {
  if (status === 401) {
    return new AccountQueryError('auth', '凭据已失效（HTTP 401）：控制台会话 Cookie 需要重新复制，控制密钥需要重新签发', status)
  }
  if (status === 403) {
    return new AccountQueryError('forbidden', '当前凭据不能读额度/账单（HTTP 403）：runtime key（sk-amr-…）会被官方拒绝，请改用控制密钥或控制台会话', status)
  }
  if (body.includes('workspace_not_authorized')) {
    return new AccountQueryError('forbidden', '该凭据对目标工作区没有授权（workspace_not_authorized）', status)
  }
  return undefined
}

/** OpenDesign 订阅额度 + 钱包余额适配器。 */
export const openDesignUsageAdapter: AccountAdapter = {
  id: 'opendesign-usage',
  defaultBaseUrl: OPEN_DESIGN_BASE,
  // 这是控制台会话/控制密钥的接口，改址没有意义（改到第三方只会把会话送出去）。
  allowsBaseUrlOverride: false,
  async query(ctx: AccountQueryContext): Promise<AccountQueryResult> {
    const kind = credentialKind(ctx.credential)
    if (kind === 'runtime') {
      throw new AccountQueryError(
        'forbidden',
        '这是推理用的 API Key（sk-amr-…）：额度/账单接口按官方要求拒绝 runtime key。'
        + '请改用「设备登录控制密钥」或控制台会话 Cookie（控制台 → 设置里可查授权方式）',
      )
    }
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const commonHeaders: Record<string, string> = { origin: CONSOLE_ORIGIN, referer: CONSOLE_REFERER }
    const headers = kind === 'cookie' ? { ...commonHeaders, cookie: ctx.credential } : commonHeaders

    /**
     * 打一个控制台接口。
     * @param path - 以 `/` 开头的路径。
     * @returns 解析后的 JSON。
     */
    const call = async (path: string): Promise<unknown> => requestJson({
      url: `${base}${path}`,
      method: 'GET',
      timeoutMs: ctx.timeoutMs,
      headers,
      // 控制密钥走 Bearer；Cookie 形态**不能**带 authorization（那是另一种身份）。
      ...kind === 'control' ? { credential: ctx.credential } : {},
      classifyFailure,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })

    const current = asRecord(await call('/api/v1/workspaces/current'))
    const workspaceId = stringOfValue(current['workspaceId'])
    if (workspaceId === '') {
      throw new AccountQueryError('malformed', '工作区信息里没有 workspaceId（控制台接口可能已变更）')
    }

    // 窗口先读 `/billing/preflight`：2026-10-21 实测它**接受设备登录控制密钥**，返回
    // `codingPlan.windows`；`coding-plan-usage` 仍只认控制台会话（控制密钥打它是 401），
    // 所以按 preflight → coding-plan-usage 的顺序兜底，两种凭据都能拿到窗口。
    const planCall = async (): Promise<unknown> => {
      try {
        return await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/preflight`)
      } catch (primary) {
        try {
          return await call(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/coding-plan-usage`)
        } catch {
          throw primary
        }
      }
    }

    // 两个数据面各自成功/失败：钱包能读、窗口读不到时，**照样给出钱包**并说明缺口，
    // 而不是因为有一步失败就把整张卡判成失败（那会让用户以为余额也没了）。
    const [planOutcome, summaryOutcome] = await Promise.allSettled([
      planCall(),
      call(`/api/v1/billing/summary?timeZone=${encodeURIComponent(localTimeZone())}`),
    ])

    const facts: OpenDesignBillingFacts | null = summaryOutcome.status === 'fulfilled'
      ? parseBillingSummary(summaryOutcome.value)
      : null
    const rate = facts?.creditsPerUsd ?? null

    const notes: string[] = []
    let windows: AccountWindow[] = []
    if (planOutcome.status === 'fulfilled') {
      const parsed = parseCodingPlanUsage(planOutcome.value)
      windows = parsed.windows.map(window => asDisplayWindow(window, rate))
      if (parsed.note !== null) notes.push(parsed.note)
    } else {
      const reason = planOutcome.reason
      const detail = reason instanceof AccountQueryError ? reason.message : '读取套餐窗口失败'
      // 窗口两条接口都失败时才写这句（preflight 与 coding-plan-usage 已经互为兜底）。
      notes.push(`套餐窗口读不到（preflight / coding-plan-usage 均失败：${detail}）`)
    }

    const balance = facts === null ? null : balanceOf(facts)
    if (facts === null) {
      const reason = summaryOutcome.status === 'rejected' ? summaryOutcome.reason : null
      const detail = reason instanceof AccountQueryError ? reason.message : '读取账单摘要失败'
      notes.push(`钱包余额读不到：${detail}`)
    }

    if (windows.length === 0 && balance === null) {
      const first = planOutcome.status === 'rejected' ? planOutcome.reason : summaryOutcome.status === 'rejected' ? summaryOutcome.reason : null
      if (first instanceof AccountQueryError) throw first
      throw new AccountQueryError('malformed', '额度与余额都读不到（控制台接口可能已变更）')
    }

    const note = noteOf(facts ?? {
      balanceUsd: null, creditsPerUsd: null, totalAvailableCredits: null, tier: null, subscriptionStatus: null,
      periodStart: null, periodEnd: null, totalConsumedUsd: null, totalRechargedUsd: null, usageCount: null, updatedAt: null,
    }, windows)
    if (note !== null) notes.push(note)

    return {
      ...windows.length === 0 ? {} : { windows },
      ...balance === null ? {} : { balances: [balance] },
      // 套餐计费周期是独立口径：PLUS 按月，Design Plan 窗口按 7 天滚动，两者不能互相替代。
      billingCycle: billingCycleOf(facts),
      note: notes.join('；'),
    }
  },
}
