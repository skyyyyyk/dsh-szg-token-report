/**
 * Command Code（GOAT 套餐）订阅额度：
 *  - `GET https://api.commandcode.ai/alpha/billing/credits` —— 两把额度锁 + 三笔余额；
 *  - `GET https://api.commandcode.ai/alpha/billing/subscriptions` —— **套餐账单周期**（起止与是否续费）。
 *
 * 为什么要两个接口：`credits` 只给「滚动 5 小时 / 每周」两个额度窗口，**没有任何月度信息**，
 * 于是卡片头部的「还剩多久」只能写成 `每周剩 2 天`——而用户真正关心的是「这份按月买的套餐
 * 到哪天失效」（周额度会重置，套餐到期却是彻底不能再用）。2026-11-01 实测 `subscriptions`
 * 直接下发 Stripe 风格的 `currentPeriodStart` / `currentPeriodEnd` / `cancelAtPeriodEnd`，
 * 属**厂商直给**，不需要拿用量相减去估算，因此计费周期照实展示、绝不推算。
 *
 * `credits` 实测响应（2026-10-10，本机真实账号 GOAT 订阅）：
 *
 * ```json
 * {"credits":{"belowThreshold":false,"creditThreshold":0,"monthlyCredits":0.1166577984,
 *             "purchasedCredits":0,"freeCredits":0},
 *  "windowLimits":{"limited":true,"exceeded":null,
 *                  "fiveHour":{"used":0,"cap":14,"exceeded":false,"resetAt":0},
 *                  "weekly":{"used":0,"cap":35,"exceeded":false,"resetAt":0}},
 *  "sandboxAccess":true,
 *  "sandboxMinutes":{"usedMinutes":0,"limitMinutes":0,"overageUsd":0,"resetAt":1793491200000}}
 * ```
 *
 * 两个容易读错的地方：
 *  1. **`credits.*` 是「还剩多少」而不是「总额」**：`monthlyCredits` 是本期套餐额度的剩余、
 *     `purchasedCredits` 是充值买来的剩余、`freeCredits` 是赠送剩余。三者都是 USD 且都能抵扣调用，
 *     因此「可用余额」= 三者之和，同时分项给出（口径与 [ollama.ts](./ollama.ts) 一致）。
 *  2. **`resetAt` 为 0 表示「窗口还没开始」，不是 1970-01-01**：实测未产生用量的窗口就是 0，
 *     照原样渲染会得到「56 年后重置」。0 一律当「无重置时间」处理。
 *     该字段还可能是 ISO 字符串（同业实现的测试夹具即如此），两种都收。
 *
 * 上限（`cap`）由厂商下发、单位是美元，**不在代码里写死套餐额度**。
 *
 * `subscriptions` 实测响应（2026-11-01，同一账号，字段已脱敏）：
 *
 * ```json
 * {"success":true,
 *  "data":{"id":"sub_…","status":"active",
 *          "planId":"individual-goat",
 *          "currentPeriodStart":"2026-10-11T04:54:52.000Z",
 *          "currentPeriodEnd":"2026-11-11T04:54:52.000Z",
 *          "cancelAtPeriodEnd":true,
 *          "cancelAt":"2026-11-11T04:54:52.000Z",
 *          "canceledAt":"2026-10-13T06:54:15.000Z",
 *          "endedAt":null}}
 * ```
 *
 * 读这个响应的三条纪律：
 *  1. **周期起止照抄，不推算**：`currentPeriodStart` / `currentPeriodEnd` 是账单周期本身，
 *     属供应商直给，标「约」都是错的（「约」只留给按月倒推出来的值）。
 *  2. **`cancelAtPeriodEnd` 必须展示**：「还剩 10 天」与「10 天后彻底不能用」是两种处境——
 *     周额度会重置、套餐不会。为 true 时卡片与工具输出都要写「到期不续」。
 *  3. **读不到不算失败**：额度（`credits`）才是这张卡的主体，周期接口 404/无记录时
 *     只少一行「计费周期」，卡片照常显示额度，并在说明里点名哪一块没读到。
 *
 * @module dsh-szg-token-report/accounts/adapters/commandcode
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, booleanOf, getJson, numberOf, percentOf, probeJson, stringOfValue, timeOf } from '../http.ts'
import type { AccountBalance, AccountBillingCycle, AccountWindow, AccountWindowKind } from '../../protocol.ts'

/** 控制台地址（额度接口挂在同一站点）。 */
export const COMMANDCODE_API_BASE = 'https://api.commandcode.ai'
/** 套餐账单周期接口路径（`GET`，与额度同一站点同一把 Key）。 */
export const COMMANDCODE_SUBSCRIPTIONS_PATH = '/alpha/billing/subscriptions'
/**
 * 探针用的推理端点（OpenAI 兼容）。
 *
 * 为什么不复用 `/alpha/billing/*`：额度接口**没有任何月额度上限字段**，判不出「用完」；
 * 唯一能拿到「上游是否还让你调」的地方就是推理端点本身。
 */
export const COMMANDCODE_PROBE_PATH = '/provider/v1/chat/completions'
/**
 * 探针用的模型。
 *
 * 必须是该端点**确实支持**的模型：2026-11-03 实测，不存在的模型会先被参数校验拦掉
 * （`unsupported_model`），根本摸不到额度闸门，探针就永远没有结论。
 * 选 deepseek 系是因为它在本机最常用、单价最低，且三个模型实测都返回同一句额度错误，
 * 说明额度闸门是**账号级**的，用哪个模型探都一样。
 */
export const COMMANDCODE_PROBE_MODEL = 'deepseek/deepseek-v4.1-flash'
/** 币种：额度上限以美元计价。 */
const CURRENCY = 'USD'

/** 套餐 id → 展示标签；**不认识的 id 不给标签**（宁缺勿猜，别把内部 id 直接怼到界面上）。 */
const PLAN_LABELS: Record<string, string> = {
  'individual-goat': 'GOAT 套餐',
}

/** 窗口键 → （周期身份, 展示名）。 */
const WINDOW_KEYS: Array<[string, AccountWindowKind, string]> = [
  ['fiveHour', 'rolling', '滚动（5 小时）'],
  ['weekly', 'weekly', '每周'],
]

/** 套餐账单周期视图（只留卡片与说明要用的那几件事）。 */
export interface CommandCodeSubscription {
  /** 套餐 id（如 `individual-goat`）；未下发时为 null。 */
  planId: string | null
  /** 订阅状态（`active` / `canceled`…）；未下发时为 null。 */
  status: string | null
  /** 本计费周期开始（epoch 毫秒）。 */
  periodStart: number | null
  /** 本计费周期结束（epoch 毫秒）。 */
  periodEnd: number | null
  /**
   * 是否**到期不续**（厂商的 `cancelAtPeriodEnd`：已排定取消的订阅为 true）。
   *
   * `true` = 到期后这条通道彻底不能用（**不是**周额度重置那种「下周还有」）；
   * `null` = 供应商没说，不猜。
   */
  cancelAtPeriodEnd: boolean | null
}

/**
 * 解析套餐账单周期响应。
 *
 * 兼容两种外包装：正常是 `{ success, data: {...} }`，若哪天改成把字段摊在根上也能读。
 * 起止只认 `currentPeriodStart` / `currentPeriodEnd` 这两个字段，别拿 `cancelAt` 顶替终点
 * （未取消时它是 null）。
 * @param body - `/alpha/billing/subscriptions` 的 JSON。
 * @returns 订阅视图；连起止都读不到（或 `success: false`、`data: null`）时为 null。
 */
export function parseCommandCodeSubscription(body: unknown): CommandCodeSubscription | null {
  const root = asRecord(body)
  if (booleanOf(root['success']) === false) return null
  const wrapped = asRecord(root['data'])
  const record = Object.keys(wrapped).length > 0 ? wrapped : root
  const periodStart = timeOf(record['currentPeriodStart'])
  const periodEnd = timeOf(record['currentPeriodEnd'])
  if (periodStart === null && periodEnd === null) return null
  return {
    planId: stringOfValue(record['planId']),
    status: stringOfValue(record['status']),
    periodStart,
    periodEnd,
    cancelAtPeriodEnd: booleanOf(record['cancelAtPeriodEnd']),
  }
}

/**
 * 把订阅视图折成卡片要的计费周期。
 *
 * 只有**起止都齐且结束晚于开始**才产出一条周期——缺一半就留空，绝不拿窗口剩余顶替。
 * @param subscription - 订阅视图；读不到时为 null。
 * @returns 计费周期；不成立时为 null。
 */
export function billingCycleOf(subscription: CommandCodeSubscription | null): AccountBillingCycle | null {
  if (subscription === null) return null
  const { periodStart, periodEnd, planId } = subscription
  if (periodStart === null || periodEnd === null) return null
  if (!(periodEnd > periodStart)) return null
  return {
    start: periodStart,
    end: periodEnd,
    label: planId === null ? null : PLAN_LABELS[planId] ?? null,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  }
}

/**
 * 本地日期文本（说明用，形如 `11-11`）。
 * @param epochMs - epoch 毫秒。
 * @returns `MM-DD` 文本。
 */
function dayText(epochMs: number): string {
  const date = new Date(epochMs)
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/**
 * 拼装卡片口径说明。
 *
 * 三块内容：额度口径（永远有）、计费周期来源与续费状态（读到才有）、周期读取失败的如实交代。
 * @param baseNote - 额度层面的口径说明；没有时为 null。
 * @param cycle - 折出来的计费周期。
 * @param cycleFailure - 计费周期读取失败的文案；成功时为 null。
 * @returns 可直接展示的说明文本。
 */
export function commandCodeNote(
  baseNote: string | null,
  cycle: AccountBillingCycle | null,
  cycleFailure: string | null,
): string {
  const parts: string[] = baseNote === null || baseNote.length === 0 ? [] : [baseNote]
  if (cycle !== null) {
    parts.push(`套餐计费周期（${dayText(cycle.start)} → ${dayText(cycle.end)}）来自 /alpha/billing/subscriptions，是厂商下发的账单周期，与上面两个额度窗口不是一回事。`)
    if (cycle.cancelAtPeriodEnd === true) {
      parts.push(`订阅已排定到期不续：${dayText(cycle.end)} 之后这条通道彻底不能调用（额度不会像周窗口那样重置），要用需重新订阅。`)
    }
  }
  if (cycleFailure !== null) {
    parts.push(`套餐计费周期读取失败：${cycleFailure}。这只影响「计费周期」那一行，额度与余额照常。`)
  }
  return parts.join(' ')
}

/**
 * 读一个可能「缺失」的金额字段。
 * @param value - 原始值。
 * @returns 有限数或 null。
 */
function optionalNumber(value: unknown): number | null {
  return numberOf(value)
}

/**
 * 读重置时间：接受 epoch 毫秒与 ISO 字符串，**0 视为「无重置时间」**。
 * @param value - 原始值。
 * @returns 毫秒时间戳或 null。
 */
export function resetTimeOf(value: unknown): number | null {
  const numeric = numberOf(value)
  if (numeric !== null) return numeric > 0 ? numeric : null
  return timeOf(value)
}

/**
 * 解析一个窗口。
 * @param kind - 周期身份。
 * @param label - 展示名。
 * @param raw - 厂商给出的窗口对象。
 * @returns 周期窗口；连上限都读不到时为 null。
 */
function windowOf(kind: AccountWindowKind, label: string, raw: unknown): AccountWindow | null {
  const record = asRecord(raw)
  const cap = numberOf(record['cap'])
  const used = numberOf(record['used'])
  if (cap === null && used === null) return null
  const total = cap !== null && cap > 0 ? cap : null
  const usedAmount = used === null ? null : Math.max(0, used)
  const remainingAmount = total !== null && usedAmount !== null ? Math.max(0, total - usedAmount) : null
  const byPercent = percentOf(record['percent'] ?? record['usedPercent'])
  const percentUsed = byPercent ?? (total !== null && usedAmount !== null
    ? Math.max(0, Math.min(100, Math.round((usedAmount / total) * 100)))
    : null)
  const exceeded = booleanOf(record['exceeded']) === true
  const resetsAt = resetTimeOf(record['resetAt'])
  return {
    kind,
    label,
    percentUsed,
    percentRemaining: percentUsed === null ? null : 100 - percentUsed,
    usedAmount,
    totalAmount: total,
    remainingAmount,
    unit: CURRENCY,
    resetsAt,
    resetInSec: null,
    // 起点：接口只给 resetAt；5 小时/每周窗口由展示层按固定窗口长倒推（窗口定义即「重置往前一个窗口长」）。
    startsAt: null,
    startsAtApproximate: false,
    status: exceeded || (remainingAmount !== null && remainingAmount <= 0) ? 'rate-limited' : 'ok',
    // 窗口未开始（resetAt=0）不算「等待更新」：那时根本没有应当重置的周期。
    awaitingUpdate: resetsAt !== null && resetsAt <= Date.now(),
  }
}

/**
 * 解析额度响应。
 * @param body - `/alpha/billing/credits` 的 JSON。
 * @returns 周期窗口与余额。
 * @throws AccountQueryError - 窗口与额度都读不到（接口已改版）。
 */
export function parseCommandCodeCredits(body: unknown): { windows: AccountWindow[]; balances: AccountBalance[]; note: string | null } {
  const record = asRecord(body)
  const limits = asRecord(record['windowLimits'])
  const windows: AccountWindow[] = []
  for (const [key, kind, label] of WINDOW_KEYS) {
    const window = windowOf(kind, label, limits[key])
    if (window !== null) windows.push(window)
  }

  const credits = asRecord(record['credits'])
  const monthly = optionalNumber(credits['monthlyCredits'])
  const purchased = optionalNumber(credits['purchasedCredits'])
  const free = optionalNumber(credits['freeCredits'])
  const hasAnyCredit = monthly !== null || purchased !== null || free !== null
  const balances: AccountBalance[] = hasAnyCredit
    ? [{
        currency: CURRENCY,
        available: Math.max(0, monthly ?? 0) + Math.max(0, purchased ?? 0) + Math.max(0, free ?? 0),
        toppedUp: purchased,
        granted: monthly === null && free === null ? null : Math.max(0, monthly ?? 0) + Math.max(0, free ?? 0),
        usable: null,
        keyLimit: null,
        keyLimitRemaining: null,
        negative: false,
      }]
    : []

  // 沙箱时长是另一个计量口径（分钟），只有账号真的配了限额才展示，避免 0/0 的噪音。
  const sandbox = asRecord(record['sandboxMinutes'])
  const sandboxLimit = numberOf(sandbox['limitMinutes'])
  const sandboxUsed = numberOf(sandbox['usedMinutes'])
  if (sandboxLimit !== null && sandboxLimit > 0 && sandboxUsed !== null) {
    windows.push({
      kind: 'monthly',
      label: '沙箱（分钟）',
      percentUsed: Math.max(0, Math.min(100, Math.round((sandboxUsed / sandboxLimit) * 100))),
      percentRemaining: Math.max(0, Math.min(100, 100 - Math.round((sandboxUsed / sandboxLimit) * 100))),
      usedAmount: sandboxUsed,
      totalAmount: sandboxLimit,
      remainingAmount: Math.max(0, sandboxLimit - sandboxUsed),
      unit: '分钟',
      resetsAt: resetTimeOf(sandbox['resetAt']),
      resetInSec: null,
      // 沙箱是分钟额度的月度周期；接口没给起点，展示层按月度近似推算并标「约」。
      startsAt: null,
      startsAtApproximate: false,
      status: sandboxUsed >= sandboxLimit ? 'rate-limited' : 'ok',
      awaitingUpdate: false,
    })
  }

  if (windows.length === 0 && balances.length === 0) {
    throw new AccountQueryError('malformed', '响应里没有可识别的额度字段（接口可能已变更）')
  }

  const belowThreshold = booleanOf(credits['belowThreshold']) === true
  const threshold = optionalNumber(credits['creditThreshold'])
  const note = belowThreshold
    ? `余额已低于告警阈值${threshold === null ? '' : ` ${threshold} ${CURRENCY}`}，请及时充值。滚动与每周上限是两把独立的锁，同时约束同一批请求。`
    : '滚动与每周上限是两把独立的锁，同时约束同一批请求，不能相加；额度以美元计价。'
  return { windows, balances, note }
}

/** Command Code 订阅额度适配器（两把额度锁 + 三笔余额 + 套餐账单周期）。 */
export const commandCodeCreditsAdapter: AccountAdapter = {
  id: 'commandcode-credits',
  defaultBaseUrl: COMMANDCODE_API_BASE,
  allowsBaseUrlOverride: false,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const shared = {
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    }
    const body = await getJson({
      url: `${base}/alpha/billing/credits`,
      classifyFailure: classifyFailure,
      ...shared,
    })
    const parsed = parseCommandCodeCredits(body)
    // 账单周期是**加分项**：额度才是这张卡的主体，周期接口读不到不该把整张卡变成查询失败。
    let subscription: CommandCodeSubscription | null = null
    let cycleFailure: string | null = null
    try {
      subscription = parseCommandCodeSubscription(await getJson({
        url: `${base}${COMMANDCODE_SUBSCRIPTIONS_PATH}`,
        ...shared,
      }))
      // 200 但没有周期字段（如无有效订阅）：说清楚是「读不出」，不要让卡片静默少一行。
      if (subscription === null) cycleFailure = '响应里没有可识别的套餐周期（接口可能已变更，或该账号没有有效订阅）'
    } catch (error) {
      cycleFailure = error instanceof AccountQueryError ? error.message : '查询失败'
    }
    const billingCycle = billingCycleOf(subscription)
    return {
      windows: parsed.windows,
      balances: parsed.balances,
      ...billingCycle === null ? {} : { billingCycle },
      note: commandCodeNote(parsed.note, billingCycle, cycleFailure),
    }
  },
  /**
   * 实测这个账号此刻还能不能调用。
   *
   * 为什么必须实测：`/alpha/billing/credits` **不给月额度的上限**——它只有
   * `credits.monthlyCredits`（本期剩余金额）。2026-11-03 实测：月额度耗光的账号
   * 该字段仍返回 `$0.0295`（另一个账号 `$0.0596`），光看读数永远判不出「已用完」；
   * 而真发一次请求，三个模型**全部**返回 `400 insufficient credits`。
   * 探另外 20 个可能带总额的端点全部 404，所以实测是唯一判据。
   *
   * 判定细节（都是实测出来的，别想当然）：
   *  - 空 body 与不存在模型都先被**参数校验**拦掉（`expected string` / `unsupported_model`），
   *    说明额度检查排在参数校验**之后**——所以探针必须发一个**合法**的最小请求才摸得到额度闸门；
   *  - 用 `max_tokens: 1` + 单字符 prompt 把成本压到最低；
   *  - 只有响应体里出现 `insufficient credit` 才判「耗尽」；其它 400/429/超时一律「没结论」——
   *    把限流或参数错误误判成耗尽，会让人白白弃用一条还能用的通道。
   */
  async probe(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    // 优先用 deepseek 系（本机最常用、最便宜）；请求失败不影响结论，只影响本次是否有结论。
    const model = COMMANDCODE_PROBE_MODEL
    const result = await probeJson({
      url: `${base}${COMMANDCODE_PROBE_PATH}`,
      credential: ctx.credential,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    const detail = model
    if (result.status === 0) return { exhausted: null, detail }
    // 额度闸门：上游明确说「credits 不够」。
    if (/insufficient\s+credit/iu.test(result.body)) return { exhausted: true, detail }
    // 2xx = 真的受理了（哪怕内容为空）⇒ 确认还能调用。
    if (result.status >= 200 && result.status < 300) return { exhausted: false, detail }
    // 其它（429 限流 / 401 凭据 / 5xx / 参数错误）都不是「额度耗尽」的证据——没有结论。
    return { exhausted: null, detail }
  },
}

/**
 * 把该端点的失败语义翻成中文分类。
 * @param status - HTTP 状态码。
 * @param body - 响应文本（只用于判断关键词，不进入消息）。
 * @returns 分类结果；不认得时 undefined（用默认映射）。
 */
function classifyFailure(status: number, body: string): AccountQueryError | undefined {
  if (status === 404) {
    return new AccountQueryError('entitlement', '当前账号没有 Command Code 订阅（或该额度接口已下线）', status)
  }
  const text = stringOfValue(body) ?? ''
  if (text.includes('subscription') && status === 403) {
    return new AccountQueryError('entitlement', '当前账号没有 Command Code 订阅', status)
  }
  return undefined
}
