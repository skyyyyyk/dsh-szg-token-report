/**
 * 展示格式化（host 工具文本与浏览器报表共用同一口径）。
 *
 * 自包含纯函数、无 IO、无框架依赖：两侧 import 同一份实现，
 * 避免「对话里报一个数、页面上显示另一个数」这种最难查的偏差。
 *
 * @module dsh-szg-token-report/format
 */

import type { AccountBillingCycle, AccountExhaustion, AccountMode, AccountWindow } from './protocol.ts'

/**
 * 大数缩写（1234567 → 1.23M）。
 * @param value - 原始值。
 * @returns 缩写文本。
 */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(Math.round(value))
}

/**
 * 千分位整数（用于明细列，不做缩写）。
 * @param value - 原始值。
 * @returns 带分隔符的整数文本。
 */
export function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString('en-US')
}

/**
 * 金额格式化：小额保留更多位，避免整屏 `¥0.00` 看不出差异。
 * @param value - 金额（元）。
 * @returns 金额文本；非有限数返回 `—`。
 */
export function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value === 0) return '¥0'
  const abs = Math.abs(value)
  if (abs < 0.01) return `¥${value.toFixed(4)}`
  if (abs < 1) return `¥${value.toFixed(3)}`
  return `¥${value.toFixed(2)}`
}

/**
 * 命中率文本。
 * @param value - 百分数（0~100）或 null。
 * @returns 文本；null 返回 `—`。
 */
export function formatRate(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(1)}%`
}

/**
 * 环比文本（与上一期比较）。
 * @param current - 当前值。
 * @param previous - 上一期值。
 * @returns 形如 `▲12%` / `▼8%`；无法比较时为空串。
 */
export function formatDelta(current: number, previous: number): string {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return ''
  const delta = Math.round(((current - previous) / previous) * 100)
  if (delta === 0) return '＝0%'
  return `${delta > 0 ? '▲' : '▼'}${Math.abs(delta)}%`
}

/**
 * 本地时间文本 `MM-DD HH:mm`。
 * @param ts - epoch 毫秒。
 * @returns 时间文本。
 */
export function formatDateTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const at = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/**
 * 相对时间文本（刚刚 / N 分钟前 / N 小时前 / N 天前）。
 * @param ts - epoch 毫秒。
 * @param now - 当前时间。
 * @returns 相对时间文本。
 */
export function formatAgo(ts: number, now: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const gap = Math.max(0, now - ts)
  if (gap < 60_000) return '刚刚'
  if (gap < 3_600_000) return `${Math.floor(gap / 60_000)} 分钟前`
  if (gap < 86_400_000) return `${Math.floor(gap / 3_600_000)} 小时前`
  return `${Math.floor(gap / 86_400_000)} 天前`
}

/**
 * 日期短文本 `MM-DD`。
 * @param date - `YYYY-MM-DD`。
 * @returns 短日期。
 */
export function formatShortDate(date: string): string {
  return date.length >= 10 ? date.slice(5) : date
}

/**
 * 剩余时长文本（计费周期倒计时）。
 *
 * 精度只到「分钟」：供应商给的重置时间本身就没有秒级意义，多算一位只会让
 * 用户以为它很准。超过一天时不再显示分钟——「27 天 19 小时」比
 * 「27 天 19 小时 42 分」更好读，也不会因为一次刷新跳掉一分钟而抖动。
 * @param ms - 剩余毫秒。
 * @returns 形如 `不到 1 分钟` / `31 分钟` / `4 小时 31 分` / `27 天 19 小时`。
 */
export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 分钟'
  if (ms < 60_000) return '不到 1 分钟'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours === 0 ? `${days} 天` : `${days} 天 ${restHours} 小时`
}

/**
 * 重置时刻文本（本地时区，按「离现在多远」选最短且无歧义的写法）。
 *
 * 规则：同一天只给 `HH:mm`（卡片上就在今天，加日期是噪音）；明天给 `明天 HH:mm`；
 * 今年其余日期给 `MM-DD HH:mm`；跨年必须带年份——否则「01-03」在 12 月看着像已过去。
 * @param ts - 重置时刻（epoch 毫秒）。
 * @param now - 当前时间（epoch 毫秒）。
 * @returns 时刻文本；非法时间返回 `—`。
 */
export function formatResetClock(ts: number, now: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const at = new Date(ts)
  const base = new Date(now)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  const sameDay = at.getFullYear() === base.getFullYear()
    && at.getMonth() === base.getMonth()
    && at.getDate() === base.getDate()
  if (sameDay) return time
  const tomorrow = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1)
  const isTomorrow = at.getFullYear() === tomorrow.getFullYear()
    && at.getMonth() === tomorrow.getMonth()
    && at.getDate() === tomorrow.getDate()
  if (isTomorrow) return `明天 ${time}`
  if (at.getFullYear() === base.getFullYear()) return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`
}

/** 一个周期窗口的重置信息（host 文本与浏览器卡片共用同一口径）。 */
export interface WindowResetInfo {
  /**
   * 状态。
   *
   * `future` 还没到重置时间；`overdue` 已过重置时间但供应商还没给新数据（不自行恢复满额）；
   * `awaiting` 供应商自己声明窗口待更新；`unknown` 供应商没给任何时间——不编造。
   */
  state: 'future' | 'overdue' | 'awaiting' | 'unknown'
  /** 绝对重置时刻（epoch 毫秒）；没有可用时间时为 null。 */
  at: number | null
  /** 绝对重置时刻文本；没有可用时间时为 null。 */
  clock: string | null
  /** 距离重置的剩余时长文本；只有 `future` 有值。 */
  remaining: string | null
  /**
   * `at`/`clock` 是否**推算**而来：供应商只给了相对秒数（`resetInSec`）时，
   * 用「取数时间 + 剩余秒数」换算出绝对时刻。界面必须标「约」，不能冒充供应商口径。
   */
  derived: boolean
}

/**
 * 读一个周期窗口的重置信息（口径唯一入口，host 与浏览器都走这里）。
 *
 * 只用供应商给的时间，两种来源按可靠性排序：
 *  1. `resetsAt`（绝对时间，多数供应商）；
 *  2. `resetInSec`（相对秒数，按取数时间换算成绝对时间，标 `derived`；拿不到取数时间时以当前时间起算）。
 * 两者都没有就返回 `unknown`——**绝不用周期名去猜一个重置时间**。
 * @param window - 周期窗口。
 * @param now - 当前时间（epoch 毫秒）。
 * @param fetchedAt - 该卡片的取数时间（epoch 毫秒）；缺省 null（按 now 起算）。
 * @returns 重置信息。
 */
export function windowResetInfo(window: AccountWindow, now: number, fetchedAt: number | null = null): WindowResetInfo {
  if (window.awaitingUpdate) {
    return { state: 'awaiting', at: window.resetsAt, clock: null, remaining: null, derived: false }
  }
  if (window.resetsAt !== null && Number.isFinite(window.resetsAt)) {
    const at = window.resetsAt
    if (at <= now) return { state: 'overdue', at, clock: formatResetClock(at, now), remaining: null, derived: false }
    return { state: 'future', at, clock: formatResetClock(at, now), remaining: formatRemaining(at - now), derived: false }
  }
  if (window.resetInSec !== null && Number.isFinite(window.resetInSec)) {
    const base = fetchedAt !== null && Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : now
    const at = base + Math.max(0, window.resetInSec) * 1000
    if (at <= now) return { state: 'overdue', at, clock: formatResetClock(at, now), remaining: null, derived: true }
    return { state: 'future', at, clock: formatResetClock(at, now), remaining: formatRemaining(at - now), derived: true }
  }
  return { state: 'unknown', at: null, clock: null, remaining: null, derived: false }
}

/**
 * 一个周期窗口的「重置时刻 + 剩余时长」一行文本（只关心终点、不需要起止时用；卡片与工具改用
 * {@link windowCycleText} 以同时给出本周期起止）。
 * @param window - 周期窗口。
 * @param now - 当前时间（epoch 毫秒）。
 * @param fetchedAt - 该卡片的取数时间；缺省 null。
 * @returns 形如 `11-28 09:00 重置 · 剩 27 天 19 小时`；无时间信息时为空串（不编造）。
 */
export function windowResetText(window: AccountWindow, now: number, fetchedAt: number | null = null): string {
  const info = windowResetInfo(window, now, fetchedAt)
  if (info.state === 'future' && info.clock !== null && info.remaining !== null) {
    return `${info.derived ? '约 ' : ''}${info.clock} 重置 · 剩 ${info.remaining}`
  }
  if (info.state === 'overdue') return '已过重置时间 · 等待刷新'
  return ''
}

/**
 * 固定长度窗口的时长（毫秒）：滚动 5 小时 / 每日 / 每周。月度不在此表——账单月不是固定长度。
 */
const WINDOW_LENGTH_MS: Partial<Record<AccountWindow['kind'], number>> = {
  rolling: 5 * 3_600_000,
  daily: 24 * 3_600_000,
  weekly: 7 * 24 * 3_600_000,
}

/**
 * 把时间往前推一个月（同一天、同一时刻）。
 *
 * 目标月没有这一天时取该月最后一天（03-31 往前一月 = 02-28/29），**不会**溢出到 03-03。
 * 只用于「月度周期起点」的推算，界面必须标「约」。
 * @param ts - epoch 毫秒。
 * @returns 往前一个月的 epoch 毫秒。
 */
export function minusOneMonth(ts: number): number {
  const at = new Date(ts)
  const targetMonth = at.getMonth() - 1
  const hours = at.getHours()
  const minutes = at.getMinutes()
  const seconds = at.getSeconds()
  const millis = at.getMilliseconds()
  const candidate = new Date(at.getFullYear(), targetMonth, at.getDate(), hours, minutes, seconds, millis)
  if (candidate.getDate() === at.getDate()) return candidate.getTime()
  // 目标月没有这一天：取该月最后一天（day 0 = 上个月最后一天）。
  const lastDay = new Date(at.getFullYear(), at.getMonth(), 0, hours, minutes, seconds, millis)
  return lastDay.getTime()
}

/**
 * 由周期身份与重置时间推起点（**展示层兜底**；供应商直接给了 `startsAt` 时以供应商为准）。
 *
 * - 滚动 / 每日 / 每周：窗口定义就是「重置时刻往前一个固定窗口长」⇒ 起点是精确值；
 * - 每月：账单月长度不固定（28~31 天），只能按「重置时刻往前一个月」推算 ⇒ 标近似。
 * @param kind - 周期身份。
 * @param resetsAt - 周期终点（epoch 毫秒）。
 * @returns 起点与「是否近似」；无终点时均为空。
 */
export function deriveWindowStart(
  kind: AccountWindow['kind'],
  resetsAt: number | null,
): { startsAt: number | null; startsAtApproximate: boolean } {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return { startsAt: null, startsAtApproximate: false }
  const length = WINDOW_LENGTH_MS[kind]
  if (length !== undefined) return { startsAt: resetsAt - length, startsAtApproximate: false }
  return { startsAt: minusOneMonth(resetsAt), startsAtApproximate: true }
}

/**
 * 周期起止文本（本地时区）。
 *
 * 同一天只给时间（`13:34 → 18:34`，滚动窗口最常见）；跨天给日期（`10-10 16:32 → 11-10 16:32`）；
 * 跨年带年份（否则「01-03 → 02-03」在 12 月看着像已过去）。
 * @param start - 起点（epoch 毫秒）。
 * @param end - 终点（epoch 毫秒）。
 * @param now - 当前时间（决定年份省略）。
 * @returns 起止文本。
 */
export function formatPeriodRange(start: number, end: number, now: number): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const startAt = new Date(start)
  const endAt = new Date(end)
  const baseAt = new Date(now)
  const clock = (at: Date): string => `${pad(at.getHours())}:${pad(at.getMinutes())}`
  const sameDay = startAt.getFullYear() === endAt.getFullYear()
    && startAt.getMonth() === endAt.getMonth()
    && startAt.getDate() === endAt.getDate()
  if (sameDay) return `${clock(startAt)} → ${clock(endAt)}`
  const withYear = startAt.getFullYear() !== endAt.getFullYear() || endAt.getFullYear() !== baseAt.getFullYear()
  const stamp = (at: Date): string => {
    const date = `${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    return `${withYear ? `${at.getFullYear()}-` : ''}${date} ${clock(at)}`
  }
  return `${stamp(startAt)} → ${stamp(endAt)}`
}

/** 一个周期窗口的「起止时间 + 剩余时长」展示信息（卡片与工具输出共用同一口径）。 */
export interface WindowCycleInfo {
  /** 状态（沿用 {@link windowResetInfo} 的语义）。 */
  state: WindowResetInfo['state']
  /** 起止文本；起点推不出来时退化只给终点（`null` 表示没有可用起止）。 */
  period: string | null
  /** 终点（重置时刻）文本；无时间信息时为 null。 */
  end: string | null
  /** 剩余时长文本；只有未来的窗口有值。 */
  remaining: string | null
  /** 起点是否为近似值（月度倒推）。 */
  approximate: boolean
  /** 悬停说明（推算来源）；没有需要解释的推算时为 null。 */
  title: string | null
}

/**
 * 读一个周期窗口的「从哪天到哪天 + 还剩多久」。
 *
 * 起点来源优先级：协议里的 `startsAt`（供应商口径或适配器精确推导）＞ 按窗口长/月度倒推。
 * 唯一会标「约」的是**月度倒推**——账单月不是固定长度，供应商又不给起点。
 * @param window - 周期窗口。
 * @param now - 当前时间（epoch 毫秒）。
 * @param fetchedAt - 该卡片的取数时间（把相对秒数换成绝对时刻用）；缺省 null。
 * @returns 展示信息。
 */
export function windowCycleInfo(window: AccountWindow, now: number, fetchedAt: number | null = null): WindowCycleInfo {
  const info = windowResetInfo(window, now, fetchedAt)
  if (info.state !== 'future' || info.at === null) {
    return { state: info.state, period: null, end: null, remaining: null, approximate: false, title: null }
  }
  const end = info.at
  const exactStart = window.startsAt !== null && Number.isFinite(window.startsAt) && window.startsAt < end
    ? window.startsAt
    : null
  const derived = exactStart === null
    ? deriveWindowStart(window.kind, end)
    : { startsAt: exactStart, startsAtApproximate: window.startsAtApproximate === true }
  const period = derived.startsAt === null ? null : formatPeriodRange(derived.startsAt, end, now)
  const notes: string[] = []
  if (derived.startsAtApproximate) {
    notes.push('周期起点是推算值：供应商未下发月度周期起点，按「重置时刻往前一个月」得出，可能有 1 天左右偏差；终点是供应商下发的重置时间。')
  }
  if (info.derived) {
    notes.push('终点由供应商给出的剩余秒数换算（取数时间 + 剩余秒数），不是供应商下发的绝对时间。')
  }
  return {
    state: info.state,
    period,
    end: info.clock,
    remaining: info.remaining,
    approximate: derived.startsAtApproximate,
    title: notes.length === 0 ? null : notes.join(' '),
  }
}

/**
 * 一个周期窗口的一行文本：`本周期 10-10 16:32 → 11-10 16:32 · 剩 10 天 10 小时`。
 * @param window - 周期窗口。
 * @param now - 当前时间（epoch 毫秒）。
 * @param fetchedAt - 该卡片的取数时间；缺省 null。
 * @param periodPrefix - 起止行前缀；卡片另有「计费周期」时传「额度窗口」以免两个周期混淆。
 * @returns 文本；无时间信息时为空串（调用方补「等待供应商更新」这类状态文案）。
 */
export function windowCycleText(
  window: AccountWindow,
  now: number,
  fetchedAt: number | null = null,
  periodPrefix = '本周期',
): string {
  const cycle = windowCycleInfo(window, now, fetchedAt)
  if (cycle.state === 'overdue') return '已过重置时间 · 等待刷新'
  if (cycle.state !== 'future') return ''
  const parts: string[] = []
  if (cycle.period !== null) parts.push(`${periodPrefix}${cycle.approximate ? '约' : ''} ${cycle.period}`)
  else if (cycle.end !== null) parts.push(`${cycle.end} 重置`)
  if (cycle.remaining !== null) parts.push(`剩 ${cycle.remaining}`)
  return parts.join(' · ')
}

/** 套餐计费周期（账单周期）的展示信息。 */
export interface BillingCycleInfo {
  /** 起止文本，如 `10-20 14:12 → 11-20 14:12`。 */
  period: string
  /** 距离结束的剩余时长文本；已到期时为 null。 */
  remaining: string | null
  /** 结束时间是否已过。 */
  expired: boolean
  /** 口径标签（如 `PLUS 套餐` / `Cline Pass (Monthly)`）；没有时为 null。 */
  label: string | null
  /**
   * 是否**到期不续**（`true` = 到期后彻底不能用）；供应商未说明时为 null。
   *
   * 与 {@link remaining} 配套读才有意义：`剩 10 天` + `到期不续` = 10 天后彻底不能用；
   * `剩 10 天` + 续费未知 = 只是「账单周期还剩 10 天」。卡片与工具输出都要把这一位显式写出来。
   */
  cancelAtPeriodEnd: boolean | null
  /** 悬停说明（写清这是供应商下发的账单周期，不是推算）。 */
  title: string
}

/**
 * 一个周期窗口是否**已经用光**（卡片上的「已用尽」标签与对话文本共用这一条判据）。
 *
 * 三个来源都算「用光」，缺一不可：
 *  1. 供应商自己给的状态 `rate-limited`（Codex / Cline / OpenCode Go 都有这一位，最权威）；
 *  2. 剩余百分比为 0——有些适配器只给百分比，不给状态（OpenDesign 的 `remaining <= 0` 已归一到状态，
 *     但 Cline 这类接口将来若只给百分比，这里兜住）；
 *  3. 剩余量为 0（只给额度单位、不给百分比的账户，如方舟 AFP、Command Code 的美元窗口）。
 *
 * 为什么不能只看百分比：额度类账户常常**百分比与剩余量都能算出 0**，只看一个来源会在
 * 另一个来源缺失（如 `percentRemaining` 被供应商省掉）时静默漏报。
 * 为什么不用 `remaining <= 阈值`：那是「快用完了」的预警，不是「用完了」。
 * 为什么 `awaitingUpdate` 时一律不算：重置时间已过、供应商还没下发新数据，
 * 卡片上那个 0 是**上一期**的读数——这时候贴「已用尽」等于断言新一期也空了，是编造。
 * @param window - 周期窗口。
 * @returns 是否已经用尽。
 */
export function windowExhausted(window: AccountWindow): boolean {
  if (window.awaitingUpdate) return false
  if (window.status === 'rate-limited') return true
  if (window.percentRemaining !== null && window.percentRemaining <= 0) return true
  if (window.remainingAmount !== null && window.remainingAmount <= 0) return true
  return false
}

/**
 * 周期的**长短**序：用尽的周期里，最长的那个决定整张卡还能不能用。
 *
 * 这不是「周期之间可相加」的同义词——恰恰相反，周期之间**不可相加**，但**有上下位关系**：
 * 月额度是整月的总量上限，它用完之后，同期的 5 小时 / 周额度即使显示还有余量，请求也会被拒。
 * 所以判「这张卡还能用吗」要取最长的那个已用尽周期，而不是「全用尽才算废」。
 */
const WINDOW_RANK: Record<AccountWindow['kind'], number> = { rolling: 1, daily: 2, weekly: 3, monthly: 4 }

/**
 * 周期的长短档位（越大越长）。
 *
 * 只在「谁卡住了这张卡」「谁的余量是死额度」这类**上下位判断**里用；
 * 绝不用来把不同周期的百分比做任何加减——周期之间仍然不可相加。
 * @param kind - 周期身份。
 * @returns 档位：rolling 1 / daily 2 / weekly 3 / monthly 4。
 */
export function windowKindRank(kind: AccountWindow['kind']): number {
  return WINDOW_RANK[kind]
}

/**
 * 周期的**短名**（「5 小时」/「周」/「月」/「每日」），用于「X 额度已用完」这类紧凑标签。
 *
 * 从供应商给的 `label` 里认关键词而不是按 `kind` 直接映射：`kind` 可能被适配器复用
 * （Command Code 的沙箱分钟用 `monthly`），按 kind 硬映射会把「沙箱（分钟）」说成「月」。
 * @param window - 周期窗口。
 * @returns 短名；认不出时原样返回 `label`（宁可长一点，也不能说错）。
 */
export function windowQuotaName(window: AccountWindow): string {
  const label = window.label
  if (label.includes('5 小时')) return '5 小时'
  if (label.includes('周')) return '周'
  if (label.includes('月')) return '月'
  if (label.includes('日')) return '每日'
  return label
}

/**
 * 一张卡上**真正卡住它**的那个额度周期。
 *
 * 判据：所有已用尽的周期里取最长的一个。返回值决定三件事——
 *  1. 卡片头的徽标文案（`月额度已用完`，而不是含糊的「部分周期已用完」）；
 *  2. 卡片是否整卡进入警示态（月 / 周这种长周期用尽，整卡在重置前都用不了）；
 *  3. **其它周期的余量是否要标注「用不上」**——最长的那个都空了，短周期的余量是死额度。
 *
 * `long` 的定义特意写在这里而不是散在渲染层：它是「多久才能恢复」的量级判断
 * （月 / 周 = 整卡长期不可用；5 小时 / 每日 = 几小时内自愈），说错方向会让用户白等。
 * @param windows - 该卡的周期列表。
 * @returns 卡住这张卡的周期与它的短名；没有周期用尽时为 null。
 */
export function quotaBlock(windows: readonly AccountWindow[]): { window: AccountWindow; name: string; text: string; long: boolean } | null {
  let blocking: AccountWindow | null = null
  for (const window of windows) {
    if (!windowExhausted(window)) continue
    if (blocking === null || WINDOW_RANK[window.kind] > WINDOW_RANK[blocking.kind]) blocking = window
  }
  if (blocking === null) return null
  const name = windowQuotaName(blocking)
  return { window: blocking, name, text: `${name}额度已用完`, long: WINDOW_RANK[blocking.kind] >= WINDOW_RANK.weekly }
}

/**
 * 一张卡整体「能不能用」的结论（把**读数**与**实测**两个来源合并后的一句话）。
 *
 * 为什么不能只看读数：有一类供应商的额度接口**不给上限**——Command Code 的 `credits`
 * 只有 `monthlyCredits`（本期剩余金额），月额度耗光时它照样返回 `$0.029`；
 * OpenDesign 的 Design Plan 也只有各窗口的 used/limit，没有「月度总量」这个字段。
 * 这类账户的「已用完」只能靠实测（真发一次最小请求看上游是否拒绝）得出。
 *
 * 合并规则（顺序即优先级）：
 *  1. 实测确认调不动（`exhaustion.exhausted === true`）⇒ **额度已用完**，且算「整卡」不可用
 *     ——这是事实，优先级高于任何读数；即使所有窗口都显示还有余量也必须这么判
 *     （那正是「读数骗人」的场景，也是最需要标签的场景）；
 *  2. 否则看读数：有周期用尽 ⇒ 按最长的那个周期点名（见 {@link quotaBlock}）；
 *  3. 都没有 ⇒ 不贴任何「已用完」结论。
 *
 * 实测明确「能调」（`exhausted === false`）时**不推翻**读数结论：额度接口说某周期
 * 已经 0，而探针说还能调，通常是因为探针打的是另一条通道/另一个计量口径——
 * 界面照旧如实显示「该周期已用完」，只是不会因此把整卡判死（`long` 仍按周期长度算）。
 * @param windows - 该卡的周期列表。
 * @param exhaustion - 实测结论；没有测过时为 null。
 * @param cardMode - 卡片类型；API 余额卡不参与周期判定。
 * @returns 结论：短名、徽标文案、是否整卡不可用、判据来源；没有结论时为 null。
 */
export function cardQuotaVerdict(
  windows: readonly AccountWindow[],
  exhaustion: AccountExhaustion | null | undefined,
  cardMode: AccountMode,
): { name: string | null; text: string; whole: boolean; source: 'probe' | 'reported' | 'reading'; title: string | null } | null {
  // API 余额卡没有「周期额度」这回事：余额归零由余额行自己表达。
  const block = cardMode === 'api' ? null : quotaBlock(windows)
  if (exhaustion !== null && exhaustion !== undefined && exhaustion.exhausted === true) {
    const where = exhaustion.detail === null ? '' : `（实测模型 ${exhaustion.detail}）`
    return {
      name: null,
      text: '额度已用完',
      // 实测 = 上游真的不让调了。不论哪个周期耗尽，此刻整条通道都不可用。
      whole: true,
      source: exhaustion.source,
      title: `实测确认无法调用${where}：上游拒绝了最小测试请求（额度耗尽）。这个结论来自真实调用，`
        + '不是从额度百分比推算的——有些供应商的额度接口不给上限，读数会一直显示「还剩一点」。',
    }
  }
  if (block === null) return null
  return { name: block.name, text: block.text, whole: block.long, source: 'reading', title: null }
}

/**
 * 读套餐计费周期（账单周期）的展示信息。
 *
 * 与额度窗口分开：**这里是「套餐买到哪天」**，窗口是「额度何时重置」。供应商、
 * 两个周期的长度都可能不同（PLUS 按月、Design Plan 窗口按 7 天滚动），所以绝不混用。
 * @param cycle - 供应商下发的计费周期。
 * @param now - 当前时间（epoch 毫秒）。
 * @returns 展示信息。
 */
export function billingCycleInfo(cycle: AccountBillingCycle, now: number): BillingCycleInfo {
  const period = formatPeriodRange(cycle.start, cycle.end, now)
  const expired = cycle.end <= now
  const remaining = expired ? null : formatRemaining(cycle.end - now)
  const label = cycle.label
  const cancelAtPeriodEnd = cycle.cancelAtPeriodEnd ?? null
  // 「到期不续」是独立于剩余时长的一条事实：不写出来，用户会把「套餐还剩 10 天」误读成
  // 「10 天后自动续、继续能用」。已到期时也不隐藏它（那是「为什么不能用了」的解释）。
  const renewal = cancelAtPeriodEnd === true
    ? '，到期不续（之后不能再调用）'
    : cancelAtPeriodEnd === false
      ? '，到期自动续费'
      : ''
  return {
    period,
    remaining,
    expired,
    label,
    cancelAtPeriodEnd,
    title: `${label ?? '套餐'}计费周期（供应商下发）：${period}${remaining === null ? '，已到期' : `，剩 ${remaining}`}${renewal}`,
  }
}
