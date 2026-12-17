/**
 * 账户额度 / 余额区块（浏览器半边）。
 *
 * 与下方「本机用量分析」在数据口径上严格分开，因此：
 *  - 区块自带「刷新账户」按钮，与时间范围筛选、索引重建互不影响（切换今日/近 7 天不会重查供应商）；
 *  - 订阅卡按**周期**逐条展示剩余百分比与重置时间，周期之间不做任何相加或折算；
 *    API 卡只展示供应商给的余额与币种，不画上限进度条、不预测「还能用几天」；
 *  - 无数据、查询失败、未配置、暂不支持是四种不同的呈现，`0` 永远只代表真的 0。
 *
 * **卡片管理**（本文件后半段）是这个区块的第二块能力：删除（隐藏）/ 上下移动 / 从现有供应商添加。
 * 三条原则：
 *  - 管理是**显式模式**：平时卡片是干净的展示，点「管理卡片」才出现操作条、已删除区与添加面板。
 *    常驻一排按钮会让「看一眼余额」这件小事每次都多出六个可能点错的控件；
 *  - 所有改动都走**宿主**（`POST /accounts/layout`）并落到 `account-cards.json`，前端不做本地漂移，
 *    所以刷新页面、换标签页看到的顺序永远一致；
 *  - 失败**必须可见**：拒绝原因（例如「该卡片的名称由 accounts.json 定」）原样显示在 aria-live 区域，
 *    同时界面会重新拉一次快照——绝不出现「点了没反应」。
 *
 * @module dsh-szg-token-report/client/AccountCards
 */

import { useState } from 'react'
import { billingCycleInfo, cardQuotaVerdict, formatAgo, formatDateTime, quotaBlock, windowCycleInfo, windowExhausted, windowKindRank, windowQuotaName } from '../format.ts'
import {
  groupOf,
  type AccountBalance,
  type AccountBillingCycle,
  type AccountCandidate,
  type AccountCard,
  type AccountCardDraft,
  type AccountLayoutOp,
  type AccountMode,
  type AccountStatus,
  type AccountWindow,
  type AccountWindowKind,
  type AccountsData,
  type AdapterOption,
} from '../protocol.ts'

/** 订阅卡的语气色（紫）。 */
const SUBSCRIPTION_CLASS = 'szgtr-acct-sub'
/** API 卡的语气色（蓝）。 */
const API_CLASS = 'szgtr-acct-api'

/** 状态标签与说明（表格化，避免散落的 if 链）。 */
const STATUS_TEXT: Record<AccountStatus, { label: string; hint: string }> = {
  pending: { label: '加载中', hint: '正在查询供应商接口' },
  live: { label: '已更新', hint: '' },
  stale: { label: '上次数据', hint: '最近一次刷新失败，下面保留的是上一次成功取到的值' },
  unconfigured: { label: '未配置', hint: '尚未配置查询凭据' },
  unsupported: { label: '暂不支持', hint: '该账户没有可用的查询接口' },
  forbidden: { label: '无查询权限', hint: '当前凭据没有查询权限' },
  throttled: { label: '被限流', hint: '供应商限流，请稍后刷新' },
  error: { label: '查询失败', hint: '查询失败' },
}

/** 卡片类型的中文名（管理模式的下拉与候选行共用一份文案）。 */
const MODE_TEXT: Record<AccountMode, string> = {
  subscription: '订阅额度',
  api: 'API 余额',
  mixed: '订阅 + API',
}

/**
 * 币种符号前缀。
 * @param currency - 币种。
 * @returns 形如 `¥` / `$`；未知币种返回空串（由后缀位给出币种）。
 */
function currencySymbol(currency: string): string {
  if (currency === 'CNY') return '¥'
  if (currency === 'USD') return '$'
  return ''
}

/**
 * 按币种格式化金额。
 *
 * 两条约束：零值显示为 `0.00` 而不是 `0.000000`（零不是「很小的小数」）；
 * 很小的**正**余额保留到看得见第一位有效数字，绝不四舍五入成 `0.00`。
 * @param value - 金额。
 * @param currency - 币种。
 * @returns 文本。
 */
function formatAmount(value: number, currency: string): string {
  if (!Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const symbol = currencySymbol(currency)
  if (value !== 0 && abs < 1e-6) return `${symbol} < 0.000001`
  const decimals = value === 0 || abs >= 1 ? 2 : abs >= 0.01 ? 3 : abs >= 0.0001 ? 5 : 6
  const text = `${symbol} ${value.toFixed(decimals)}`.trim()
  return symbol.length > 0 ? text : `${text} ${currency}`
}

/** 金额下方的小字币种标签。 */
function currencyTag(currency: string): string {
  if (currency === 'CNY') return 'CNY'
  if (currency === 'USD') return 'USD'
  return currency
}

/**
 * 给整数部分加千位分隔符。
 * @param text - 形如 `4936.7` 的数字文本。
 * @returns 形如 `4,936.7`。
 */
function groupThousands(text: string): string {
  const dot = text.indexOf('.')
  const integer = dot < 0 ? text : text.slice(0, dot)
  const rest = dot < 0 ? '' : text.slice(dot)
  // 小数位全部保留：额度常常只有十几位有效数字（如 0.1166577984），截断会显示成 0。
  return `${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${rest}`
}

/**
 * 格式化**非金额**额度（AFP 积分、美元、分钟、credits…）。
 *
 * 为什么不能直接复用 {@link formatAmount}：那个函数按币种加 `¥`/`$` 前缀，
 * 而方舟的 AFP 与「分钟」不是货币；但它的**小数位阶梯**必须保留——
 * 额度经常只有十几位有效数字，统一 `toFixed(2)` 会把 `0.1166` 显示成 `0.12`，
 * 更会把 `0.0004` 显示成 `0.00`（看起来像用完了）。
 * @param value - 额度。
 * @param unit - 单位（`AFP` / `USD` / `分钟`）；无单位时只输出数字。
 * @returns 文本。
 */
function formatQuota(value: number, unit: string | null): string {
  if (!Number.isFinite(value)) return '—'
  if (unit === 'CNY' || unit === 'USD') return formatAmount(value, unit)
  const abs = Math.abs(value)
  let text: string
  if (value === 0) text = '0'
  else if (abs >= 100) text = value.toFixed(1)
  else if (abs >= 1) text = value.toFixed(2)
  else if (abs >= 0.01) text = value.toFixed(3)
  else if (abs >= 0.0001) text = value.toFixed(5)
  else text = value.toFixed(6)
  // 积分/次数这类量的「10000.0」没有意义：去掉小数末尾的 0（货币分支在此之前已返回，不受影响）。
  if (text.includes('.')) text = text.replace(/\.?0+$/u, '')
  const grouped = groupThousands(text)
  return unit === null || unit.length === 0 ? grouped : `${grouped} ${unit}`
}

/**
 * 周期用量的文字（「已用 X / Y 单位」）。
 *
 * 三分支的优先级是有意的：**同时有已用与总额**时给最完整的信息；
 * 只有剩余量时如实只说剩余；两者都没有（接口只给百分比）时退回百分比。
 * 绝不从百分比反推一个金额出来。
 * @param window - 周期窗口。
 * @returns 文本或 null（无可展示的量）。
 */
function amountText(window: AccountWindow): string | null {
  const unit = window.unit
  if (window.usedAmount !== null && window.totalAmount !== null) {
    return `已用 ${formatQuota(window.usedAmount, unit)} / ${formatQuota(window.totalAmount, unit)}`
  }
  if (window.remainingAmount !== null) return `剩余 ${formatQuota(window.remainingAmount, unit)}`
  if (window.usedAmount !== null) return `已用 ${formatQuota(window.usedAmount, unit)}`
  if (window.percentUsed !== null) return `已用 ${window.percentUsed}%`
  return null
}

/**
 * 周期剩余量的语气：颜色之外必须同时给出文字，色盲用户同样能读出严重程度。
 *
 * 三种语气与三句话严格对应，绝不重叠：
 *  - `exhausted`（已用尽）= **这个周期真的没额度了**：供应商把状态置为 `rate-limited`、
 *    或剩余百分比/剩余量为 0。文案固定成「已用尽」，不再写「剩余不足 10%」——
 *    后者是预警，前者是事实，两者混用会让人以为「还有 10%」。
 *  - `critical` / `warn` = 还有额度但快见底，用阈值预警。
 *  - `ok` = 不提示。
 * @param window - 周期窗口。
 * @param thresholds - 低额度阈值。
 * @returns 语气等级、文案与（用尽时）是否该画成「已空」的进度条。
 */
function windowTone(window: AccountWindow, thresholds: { warn: number; critical: number }): {
  tone: 'ok' | 'warn' | 'critical' | 'exhausted'
  text: string
} {
  if (window.awaitingUpdate) return { tone: 'warn', text: '等待供应商更新' }
  // 用尽时不在这里再写一遍：结论已经由头部数值位或胶囊标签给出，
  // 同一行重复同一句话只会把「还剩多少」这笔真正的信息挤掉（foot 位留给金额与倒计时）。
  if (windowExhausted(window)) return { tone: 'exhausted', text: '' }
  const remaining = window.percentRemaining
  if (remaining === null) return { tone: 'ok', text: '' }
  if (remaining <= thresholds.critical) return { tone: 'critical', text: `剩余不足 ${thresholds.critical}%` }
  if (remaining <= thresholds.warn) return { tone: 'warn', text: `剩余不足 ${thresholds.warn}%` }
  return { tone: 'ok', text: '' }
}

/** 周期行的 props。 */
interface WindowRowProps {
  /** 周期窗口。 */
  window: AccountWindow
  /** 低额度阈值。 */
  thresholds: { warn: number; critical: number }
  /** 当前时间（重置倒计时用）。 */
  now: number
  /** 该卡片的取数时间（把供应商的相对秒数换算成绝对时刻用）；从未成功为 null。 */
  fetchedAt: number | null
  /**
   * 起止行的前缀。
   *
   * 卡片有「计费周期」时用「额度窗口」——否则两个周期都叫「本周期」，
   * 用户会把 7 天窗口的剩余当成月度套餐的剩余（2026-10-31 用户实测踩到）。
   */
  periodPrefix: string
  /**
   * 「本行余量用不上」的原因文案（该行自己还有余量，但调不动它）。
   *
   * 两种来源，文案必须不同：
   *  - `月` / `周` / `5 小时`（读数来源）：**那个周期**空了，而它是总量上限；
   *  - `账户`（实测来源）：上游直接拒绝整条通道，与哪个周期空了无关。
   * 传空串表示「有余量但用不上，原因见图旁徽标」。
   */
  unusable?: string
}

/**
 * 一个订阅周期行（横向进度条 + 文字，宽屏下比环形图更省空间也更好比较）。
 *
 * 三层信息各回答一个问题，因此各占一行/一项：
 *  - 头部「剩余 X%」= 额度还剩多少；
 *  - 进度条下的起止时间（`10-10 16:32 → 11-10 16:32`）= 这一期从哪天到哪天；
 *  - 底部「剩 10 天 10 小时」= 距重置还有多久。
 * @param props - 周期、阈值、当前时间与取数时间。
 * @returns 行元素。
 */
function WindowRow({ window, thresholds, now, fetchedAt, periodPrefix, unusable }: WindowRowProps): React.ReactElement {
  const { tone, text } = windowTone(window, thresholds)
  const remaining = window.percentRemaining
  const exhausted = tone === 'exhausted'
  const amount = amountText(window)
  const cycle = windowCycleInfo(window, now, fetchedAt)
  // 「为什么用不上」两档文案，用途不同、**长度也不同**：
  //  - `unusableWhy`（长句）只进悬停：那里有空间把「总量上限」这层因果讲清楚；
  //  - `unusableShort`（短语）进行尾：一行里已有金额与倒计时，长句会折成两行把行高撑开。
  const unusableWhy = unusable === undefined
    ? ''
    : unusable.length === 0
      ? '账户额度已用完，本周期余量在重置前用不上'
      : `${unusable}额度已用完，它是整周期的总量上限——本周期余量在重置前用不上`
  const unusableShort = unusable === undefined
    ? ''
    : unusable.length === 0 ? '账户额度已用完' : `因为${unusable}额度已用完`
  const label = `${window.label} 剩余 ${remaining === null ? '—' : `${remaining}%`}`
    + `${amount === null ? '' : ` · ${amount}`}`
    + `${text.length > 0 ? ` · ${text}` : ''}`
    + `${unusable === undefined ? '' : ` · 该额度用不上`}`
    + `${cycle.period === null ? '' : ` · ${periodPrefix} ${cycle.approximate ? '约 ' : ''}${cycle.period}`}`
    + `${cycle.remaining === null ? '' : ` · 剩 ${cycle.remaining}`}`
  const className = [
    'szgtr-window',
    exhausted ? 'szgtr-window-spent' : '',
    // 被更长的用尽周期卡住：整行压暗（余量是死额度），但数字照旧如实显示。
    unusable === undefined ? '' : 'szgtr-window-unusable',
  ].filter(part => part.length > 0).join(' ')
  return (
    <div className={className}>
      <div className="szgtr-window-head">
        <span className="szgtr-window-name">{window.label}</span>
        {/*
          数值位与标签位分工：数值位永远只给**事实**（剩余 0%），标签位给**结论**（已用完）。
          百分比缺失时数值位没有事实可写，此时由标签位顶上——界面上「已用完」只出现一次，
          同一行里同一句话写两遍会把注意力浪费在重复上。
        */}
        {exhausted && remaining === null
          ? <span className="szgtr-window-value szgtr-window-exhausted">已用完</span>
          : <span className={`szgtr-window-value szgtr-window-${unusable === undefined ? tone : 'ok'}`}>
              {remaining === null ? '—' : `剩余 ${remaining}%`}
            </span>}
        {exhausted && remaining !== null ? <span className="szgtr-pill-spent">已用完</span> : null}
        {/* 余量用不上：这枚标签解释「为什么绿字却调不动」，必须贴在数值同一行。 */}
        {unusable !== undefined && !exhausted
          ? <span className="szgtr-pill-unusable" title={unusableWhy}>
              用不上
            </span>
          : null}
      </div>
      {remaining === null ? null : (
        <div
          className={`szgtr-bar szgtr-bar-${exhausted ? 'exhausted' : unusable === undefined ? tone : 'unusable'}`}
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={remaining}
        >
          {/* 用尽时宽度是**真的 0**：留 2% 的色块会被读成「还剩一点」，与标签自相矛盾。 */}
          <i style={{ width: `${exhausted ? 0 : Math.max(remaining === 0 ? 0 : 2, remaining)}%` }} />
        </div>
      )}
      {cycle.period === null ? null : (
        <div className="szgtr-window-period" title={cycle.title ?? undefined}>
          <span>{periodPrefix}</span>
          {cycle.approximate ? <span className="szgtr-window-period-approx" title={cycle.title ?? undefined}>约</span> : null}
          <span>{cycle.period}</span>
        </div>
      )}
      <div className="szgtr-window-foot">
        <span>{amount ?? '—'}</span>
        {text.length > 0 ? <span className={`szgtr-window-note szgtr-window-${tone}`}>{text}</span> : null}
        {unusable !== undefined && !exhausted
          // 原因只做次级灰字：主结论已经是数值旁的「用不上」胶囊，这里再上一档橙色就是
          // 同一件事喊两遍（一行里两个警示色会让人以为有两件不同的麻烦）。
          ? <span className="szgtr-window-cycle" title={unusableWhy}>{unusableShort}</span>
          : null}
        {cycle.state === 'overdue'
          ? <span className="szgtr-window-cycle">已过重置时间 · 等待刷新</span>
          : cycle.remaining === null ? null : <span className="szgtr-window-cycle">剩 {cycle.remaining}</span>}
      </div>
    </div>
  )
}

/**
 * 套餐计费周期行（账单周期）。
 *
 * 与额度窗口分开渲染：这里回答「套餐买到哪天」，下面的窗口行回答「额度何时重置」。
 * OpenDesign 的 PLUS 套餐按月计费，但 Design Plan 额度窗口是 7 天滚动——两组日期必须各自成行。
 * @param props - 计费周期与当前时间。
 * @returns 行元素。
 */
function BillingCycleRow({ cycle, now }: { cycle: AccountBillingCycle; now: number }): React.ReactElement {
  const info = billingCycleInfo(cycle, now)
  return (
    <div className="szgtr-acct-billing" title={info.title}>
      <span className="szgtr-acct-billing-label">计费周期</span>
      <span className="szgtr-acct-billing-range">{info.period}</span>
      {info.expired
        ? <span className="szgtr-window-critical">已到期</span>
        : <span className="szgtr-acct-billing-remain">剩 {info.remaining}</span>}
      {info.cancelAtPeriodEnd === true
        ? <span className="szgtr-acct-billing-cancel" title="该订阅已排定到期不续：到期后这条通道彻底不能调用，额度不会像周窗口那样重置">到期不续</span>
        : null}
      {info.label === null ? null : <span className="szgtr-muted">· {info.label}</span>}
    </div>
  )
}

/** 计费周期徽标的排序权重：周期越长越能代表「套餐剩余时间」。 */
const CYCLE_RANK: Record<AccountWindowKind, number> = { rolling: 0, daily: 1, weekly: 2, monthly: 3 }

/** 没有计费周期时，徽标按窗口身份说明这是哪个窗口的剩余（避免被读成「套餐剩余」）。 */
const CYCLE_SHORT: Record<AccountWindowKind, string> = {
  rolling: '5 小时窗',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
}

/**
 * 卡片头部的「还剩多久」徽标。
 *
 * 优先级：**供应商下发的套餐计费周期** > 周期最长的额度窗口。
 * 为什么必须这样排：OpenDesign 的 PLUS 套餐按月计费（10-20 → 11-20），而 Design Plan 额度窗口
 * 只有 7 天——先取窗口会把「套餐还剩 20 天」显示成「剩 3 天」（2026-10-31 用户实测踩到）。
 *
 * 没有计费周期时**不写成「本期剩」**，而是带上窗口身份（`每周剩 3 天` / `5 小时窗剩 4 小时`），
 * 避免又把它读成套餐剩余。卡片类型是 `api` 时返回 null：余额不过期，没有周期可言。
 *
 * 当卡上**已有周期用尽**时，把「剩 X」改写成「X 后重置」：此时同一行里紧挨着「已用完」，
 * 「每月剩 10 天 23 小时」会被读成「每月还剩 10 天的量」——而它说的是时间。只有这种
 * 会撞车的场景才改措辞，其它时候保持原样（措辞一改，老用户的扫读节奏也会变）。
 * @param card - 账户卡片。
 * @param now - 当前时间。
 * @param spoiled - 卡上是否已有周期用尽（决定是否要消歧）。
 * @returns 徽标文案与悬停说明；没有可用时间信息时为 null。
 */
function cardCycleBadge(card: AccountCard, now: number, spoiled: boolean): { text: string; title: string } | null {
  if (card.mode === 'api') return null
  if (card.billingCycle !== null) {
    const billing = billingCycleInfo(card.billingCycle, now)
    // 「到期不续」必须在徽标上就能看到：只写「套餐剩 10 天」会被读成「10 天后自动续、继续能用」。
    const renewal = billing.cancelAtPeriodEnd === true ? '（不续）' : ''
    return billing.expired
      ? { text: `套餐已到期${renewal}`, title: billing.title }
      : { text: `套餐剩 ${billing.remaining}${renewal}`, title: billing.title }
  }
  const ranked = [...card.windows].sort((left, right) => CYCLE_RANK[right.kind] - CYCLE_RANK[left.kind])
  for (const window of ranked) {
    const cycle = windowCycleInfo(window, now, card.fetchedAt)
    if (cycle.state === 'future' && cycle.remaining !== null) {
      const period = cycle.period === null
        ? ''
        : `（${cycle.approximate ? '约 ' : ''}${cycle.period}）`
      return {
        text: spoiled
          ? `${CYCLE_SHORT[window.kind]} ${cycle.remaining}后重置`
          : `${CYCLE_SHORT[window.kind]}剩 ${cycle.remaining}`,
        title: `${window.label}${period} · 这是该额度窗口的剩余时间（多久后重置），不是套餐账单周期，也不是剩余额度`,
      }
    }
    if (cycle.state === 'awaiting' || cycle.state === 'overdue') {
      return {
        text: '等待更新',
        title: `${window.label}周期已到重置时间，供应商尚未下发新数据；卡片保留上次读数，不自行恢复满额`,
      }
    }
  }
  return null
}

/**
 * 一条余额行。
 * @param props - 余额。
 * @returns 行元素。
 */
function BalanceRow({ balance }: { balance: AccountBalance }): React.ReactElement {
  const detail: Array<{ label: string; value: string }> = []
  if (balance.toppedUp !== null) detail.push({ label: '充值余额', value: formatAmount(balance.toppedUp, balance.currency) })
  if (balance.granted !== null) detail.push({ label: '赠送余额', value: formatAmount(balance.granted, balance.currency) })
  return (
    <div className="szgtr-balance">
      <div className="szgtr-balance-main">
        <span className="szgtr-balance-value">
          {balance.available === null ? '—' : formatAmount(balance.available, balance.currency)}
        </span>
        <span className="szgtr-balance-currency">{currencyTag(balance.currency)}</span>
      </div>
      <div className="szgtr-balance-label">
        可用余额
        {balance.negative ? <span className="szgtr-window-critical"> · 余额为负（欠费）</span> : null}
        {balance.usable === false && !balance.negative ? <span className="szgtr-window-critical"> · 余额不足，无法调用</span> : null}
      </div>
      {detail.length > 0 ? (
        <div className="szgtr-balance-detail">
          {detail.map(item => <span key={item.label}>{item.label} {item.value}</span>)}
        </div>
      ) : null}
      {balance.keyLimitRemaining !== null || balance.keyLimit !== null ? (
        <div className="szgtr-balance-keylimit">
          Key 限额：剩余 {balance.keyLimitRemaining === null ? '—' : formatAmount(balance.keyLimitRemaining, balance.currency)}
          {balance.keyLimit === null ? '' : ` / 总额 ${formatAmount(balance.keyLimit, balance.currency)}`}
          <span className="szgtr-muted">（Key 限额 ≠ 账户余额）</span>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 「未配置」时该配什么。
 *
 * 两类账户的出路完全不同，必须分开说：OAuth 类订阅的令牌由授权流程写入记录，
 * 用户要做的是**去登录**；密钥类账户要做的是**去填 Key**（AK/SK 型还要说清是「两个」）。
 * @param props - 账户卡。
 * @returns 提示元素；无需提示时为 null。
 */
function CredentialHint({ card }: { card: AccountCard }): React.ReactElement | null {
  if (card.recordKey !== null) {
    return (
      <div className="szgtr-hint">
        令牌来自授权记录 <code>{card.recordKey}</code>：完成该供应商的登录后自动生效，无需手动填写 Key。
      </div>
    )
  }
  const names = [...card.credentialRefs, ...card.secretRefs]
  if (names.length === 0) return null
  if (card.secretRefs.length > 0) {
    return (
      <div className="szgtr-hint">
        该账户需要成对的两个凭据：<code>{[...card.credentialRefs, ...card.secretRefs].join(' 与 ')}</code>
        （在设置 → 模型与密钥里填写，缺一个就无法查询）
      </div>
    )
  }
  return (
    <div className="szgtr-hint">
      配置凭据：<code>{card.credentialRefs.join(' 或 ')}</code>（在设置 → 模型与密钥里填写）
    </div>
  )
}

/** 单卡在管理模式下的操作面。 */
interface CardManageProps {
  /** 是否是该组第一张（上移不可用）。 */
  first: boolean
  /** 是否是该组最后一张（下移不可用）。 */
  last: boolean
  /** 布局操作在途。 */
  busy: boolean
  /** 正在被拖动。 */
  dragging: boolean
  /** 有别的卡片正被拖到本卡上。 */
  dropping: boolean
  /** 上移 / 下移。 */
  onMove: (delta: -1 | 1) => void
  /** 删除（隐藏，可恢复）。 */
  onHide: () => void
  /** 彻底删除（仅自定义卡片）。 */
  onRemove: () => void
  /** 改显示名。 */
  onRename: (name: string) => void
  /** 改卡片类型。 */
  onRetype: (mode: AccountMode) => void
  /** 拖拽事件。 */
  onDragStart: () => void
  onDragEnd: () => void
  onDragOver: () => void
  onDrop: () => void
}

/**
 * 卡片操作条（管理模式下出现在卡片顶部）。
 *
 * 为什么把重命名做成**行内输入**而不是弹窗：弹窗要处理焦点陷阱、Esc、遮罩点击三种退出路径，
 * 而行内输入天然就在卡片里，回车提交、Esc 取消，视觉上也直接指明「改的是哪一张」。
 * @param props - 卡片与该卡的操作面。
 * @returns 操作条元素。
 */
function CardToolbar({ card, manage }: { card: AccountCard; manage: CardManageProps }): React.ReactElement {
  const [draft, setDraft] = useState<string | null>(null)
  const locked = card.pinned
  const lockedHint = locked ? '该卡片的名称与类型由 accounts.json 定：要改请改那份配置（在这里改了也不会生效）' : ''
  return (
    <div className="szgtr-acct-tools" role="toolbar" aria-label={`${card.name} 的卡片操作`}>
      <button
        type="button"
        className="szgtr-acct-drag"
        draggable
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = 'move'
          // 必须 setData：Chrome 在 dataTransfer 为空时不会触发 dragover/drop。
          event.dataTransfer.setData('text/plain', card.id)
          manage.onDragStart()
        }}
        onDragEnd={manage.onDragEnd}
        aria-label={`拖动 ${card.name} 调整顺序（也可用旁边的上下按钮）`}
        title="拖动排序（键盘可用 ↑ ↓）"
      >
        ⠿
      </button>
      <button
        type="button"
        className="szgtr-tool"
        onClick={() => { manage.onMove(-1) }}
        disabled={manage.first || manage.busy}
        aria-label={`上移 ${card.name}`}
        title={manage.first ? '已经是第一张' : '上移'}
      >
        ↑
      </button>
      <button
        type="button"
        className="szgtr-tool"
        onClick={() => { manage.onMove(1) }}
        disabled={manage.last || manage.busy}
        aria-label={`下移 ${card.name}`}
        title={manage.last ? '已经是最后一张' : '下移'}
      >
        ↓
      </button>

      {draft === null ? (
        <button
          type="button"
          className="szgtr-tool"
          onClick={() => { setDraft(card.name) }}
          disabled={locked || manage.busy}
          aria-label={`重命名 ${card.name}`}
          title={locked ? lockedHint : '重命名（回车保存，Esc 取消）'}
        >
          ✎ 改名
        </button>
      ) : (
        <input
          className="szgtr-tool-input"
          value={draft}
          autoFocus
          aria-label={`${card.name} 的新名称`}
          onChange={(event) => { setDraft(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              const next = draft.trim()
              setDraft(null)
              if (next.length > 0 && next !== card.name) manage.onRename(next)
            } else if (event.key === 'Escape') {
              setDraft(null)
            }
          }}
          onBlur={() => { setDraft(null) }}
        />
      )}

      <select
        className="szgtr-tool"
        value={card.mode}
        disabled={locked || manage.busy}
        aria-label={`${card.name} 的卡片类型`}
        title={locked ? lockedHint : '改卡片类型（只影响归到哪个分组与标签，不改变数据口径）'}
        onChange={(event) => { manage.onRetype(event.target.value as AccountMode) }}
      >
        <option value="subscription">{MODE_TEXT.subscription}</option>
        <option value="api">{MODE_TEXT.api}</option>
        <option value="mixed">{MODE_TEXT.mixed}</option>
      </select>

      <button
        type="button"
        className="szgtr-tool szgtr-tool-danger"
        onClick={manage.onHide}
        disabled={manage.busy}
        aria-label={`删除 ${card.name}`}
        title="从报表里删除（可在「已删除」里恢复）"
      >
        ✕ 删除
      </button>
      {card.source === 'custom' ? (
        <button
          type="button"
          className="szgtr-tool"
          onClick={manage.onRemove}
          disabled={manage.busy}
          aria-label={`彻底删除 ${card.name}`}
          title="从布局文件里彻底移除（不可恢复）"
        >
          彻底删除
        </button>
      ) : null}
    </div>
  )
}

/**
 * 一张卡上「已用完」的整体处境。
 *
 * 判据分两个来源（见 `format.cardQuotaVerdict`）：
 *  - **实测**：适配器真发了一次最小请求，上游拒绝 ⇒ 整卡不可用（额度接口不给上限的
 *    供应商只能这么判）；
 *  - **读数**：某个周期剩余为 0 ⇒ 按最长的那个周期点名，短于它的周期余量标「用不上」。
 * @param card - 账户卡片。
 * @returns 结论、卡住它的周期（读数来源才有）与全部用尽的周期（逐个贴标签用）。
 */
function cardSpentState(card: AccountCard): {
  verdict: ReturnType<typeof cardQuotaVerdict>
  block: ReturnType<typeof quotaBlock>
  spent: AccountWindow[]
} {
  // API 余额卡没有「周期额度」这回事：余额归零由余额行自己表达，不参与这里的判定。
  const windows = card.mode === 'api' ? [] : card.windows
  return {
    verdict: cardQuotaVerdict(card.windows, card.exhaustion, card.mode),
    block: card.mode === 'api' ? null : quotaBlock(card.windows),
    spent: windows.filter(window => windowExhausted(window)),
  }
}

/**
 * 卡片头上那条「已用完」徽标的文案与悬停说明。
 *
 * 文案必须**点名是哪个额度**（「月额度已用完」），不能只说「部分周期已用完」：
 * 后者把「整卡废了」和「几小时后自愈」说成同一件事，而这两件事的应对完全不同
 * （换通道 vs 等一会儿）。**实测来源**给的是「额度已用完」——它判的是整条通道，
 * 不是某一个周期，点周期名反而会误导（用户会去等那个周期的重置）。
 * @param verdict - 统一结论（实测或读数）。
 * @param spent - 全部用尽的周期（悬停里逐个说明何时重置）。
 * @param now - 当前时间。
 * @param fetchedAt - 该卡片的取数时间（相对秒数换算用）。
 * @returns 徽标文案与悬停说明；无需徽标时为 null。
 */
function cardSpentBadge(
  verdict: ReturnType<typeof cardQuotaVerdict>,
  spent: AccountWindow[],
  now: number,
  fetchedAt: number | null,
): { text: string; title: string } | null {
  if (verdict === null) return null
  // 每个用尽的周期都给出「什么时候恢复」：这才是看到「已用完」之后真正想知道的事。
  const detail = spent.map((window) => {
    const cycle = windowCycleInfo(window, now, fetchedAt)
    const when = cycle.remaining === null
      ? (cycle.state === 'overdue' ? '已过重置时间，等待刷新' : '重置时间未知')
      : `剩 ${cycle.remaining}后重置`
    return `${windowQuotaName(window)}：${when}`
  }).join('；')
  if (verdict.source === 'probe' || verdict.source === 'reported') {
    return {
      text: verdict.text,
      title: verdict.title ?? verdict.text,
    }
  }
  if (!verdict.whole) {
    return {
      text: verdict.text,
      title: `${verdict.text}（${detail}）。这是短周期额度，重置后自动恢复；月 / 周额度若仍有余量，这次的"用不完"只是暂时的。`,
    }
  }
  return {
    text: verdict.text,
    // 长周期用尽 = 整卡不可用：必须写清「其它周期的余量也用不上」，否则用户会盯着
    // 「5 小时还剩 94%」以为还能调，反复重试才发现在被上游拒绝。
    title: `${verdict.text}：${verdict.name ?? ''}额度是整周期的总量上限，用完之后同期的其它额度即使有余量也无法调用（${detail}）。本机用量是估算，最终以供应商账单为准。`,
  }
}

/** 一张账户卡的 props。 */
interface AccountCardViewProps {
  /** 账户卡。 */
  card: AccountCard
  /** 当前时间。 */
  now: number
  /** 是否正在刷新。 */
  refreshing: boolean
  /** 管理面；未开启管理模式时为 null。 */
  manage: CardManageProps | null
}

/**
 * 一张账户卡。
 * @param props - 账户、当前时间、刷新中标志与管理面。
 * @returns 卡片元素。
 */
function AccountCardView({ card, now, refreshing, manage }: AccountCardViewProps): React.ReactElement {
  const subscription = card.mode !== 'api'
  const status = STATUS_TEXT[card.status]
  const hasData = card.windows.length > 0 || card.balances.length > 0 || card.billingCycle !== null
  // 卡住整张卡的额度（实测结论或最长的那条用尽周期）。
  const spent = cardSpentState(card)
  const spentBadge = cardSpentBadge(spent.verdict, spent.spent, now, card.fetchedAt)
  // 订阅卡在头部给一个「本期剩多久」：这是打开报表最先想知道的那件事，不必逐行找。
  const cycle = cardCycleBadge(card, now, spent.verdict !== null)
  const className = [
    'szgtr-acct',
    subscription ? SUBSCRIPTION_CLASS : API_CLASS,
    card.status === 'stale' ? 'szgtr-acct-stale' : '',
    // 卡片本体**不因「已用完」改配色**（2026-11-03 用户口径）：额度用尽只由头部徽标与
    // 各周期的标签/斜纹表达。整卡转红会把「这张卡是什么类型」（紫=订阅/蓝=API）这条
    // 稳定信息盖掉，一屏多张卡时反而更难扫——配色是身份，标签才是状态。
    manage === null ? '' : 'szgtr-acct-managed',
    manage?.dragging === true ? 'szgtr-acct-dragging' : '',
    manage?.dropping === true ? 'szgtr-acct-dropping' : '',
  ].filter(part => part.length > 0).join(' ')
  return (
    <article
      className={className}
      aria-label={`${card.name} ${subscription ? '订阅额度' : 'API 余额'}`}
      onDragOver={manage === null ? undefined : (event) => {
        if (manage.dragging) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        manage.onDragOver()
      }}
      onDrop={manage === null ? undefined : (event) => {
        event.preventDefault()
        manage.onDrop()
      }}
    >
      {manage === null ? null : <CardToolbar card={card} manage={manage} />}

      <header className="szgtr-acct-head">
        <div className="szgtr-acct-title">
          <span className="szgtr-acct-name">{card.name}</span>
          <span className={`szgtr-acct-mode ${subscription ? 'szgtr-acct-mode-sub' : 'szgtr-acct-mode-api'}`}>
            {card.mode === 'mixed' ? '订阅 + API' : subscription ? '订阅' : 'API'}
          </span>
          {card.pinned ? <span className="szgtr-badge" title="由 accounts.json 定名，界面不能改名/换类型">配置</span> : null}
          {card.source === 'custom' ? <span className="szgtr-badge szgtr-badge-custom" title="在本页新增的自定义卡片">自建</span> : null}
        </div>
        <div className="szgtr-acct-head-right">
          {/* 「额度已用完」排在「套餐剩 X」前面：一处是结论，一处是时间，结论优先。 */}
          {spentBadge === null ? null : (
            <span
              className={`szgtr-acct-spent-badge${spent.verdict?.whole === true ? ' szgtr-acct-spent-badge-all' : ''}`}
              title={spentBadge.title}
            >
              {spentBadge.text}
            </span>
          )}
          {cycle === null ? null : (
            <span className="szgtr-acct-cycle" title={cycle.title}>{cycle.text}</span>
          )}
          <span
            className={`szgtr-acct-status szgtr-acct-status-${card.status}`}
            title={card.fetchedAt === null ? '还没有成功取过数' : `取数于 ${formatDateTime(card.fetchedAt)}（${formatAgo(card.fetchedAt, now)}）`}
          >
            {refreshing ? '刷新中…' : status.label}
          </span>
          {card.consoleUrl !== null ? (
            <a className="szgtr-acct-console" href={card.consoleUrl} target="_blank" rel="noreferrer noopener">控制台 ↗</a>
          ) : null}
        </div>
      </header>

      {card.status === 'pending' ? (
        <div className="szgtr-acct-skeleton" aria-busy="true">
          <span className="szgtr-skeleton-line" />
          <span className="szgtr-skeleton-line szgtr-skeleton-short" />
        </div>
      ) : null}

      {card.status === 'unconfigured' ? (
        <div className="szgtr-acct-body">
          <div className="szgtr-acct-note">{card.message ?? status.hint}</div>
          <CredentialHint card={card} />
        </div>
      ) : null}

      {card.status === 'unsupported' || card.status === 'forbidden' || card.status === 'throttled' || card.status === 'error' ? (
        <div className="szgtr-acct-body">
          <div className={`szgtr-acct-note${card.status === 'error' || card.status === 'forbidden' ? ' szgtr-warn-text' : ''}`}>
            {card.message ?? status.hint}
          </div>
          {card.status === 'unsupported' && card.note !== null ? <div className="szgtr-hint">{card.note}</div> : null}
        </div>
      ) : null}

      {hasData ? (
        <div className="szgtr-acct-body">
          {card.status === 'stale' ? (
            <div className="szgtr-acct-stale-badge" role="status">
              上次数据 · {card.message ?? '最近一次刷新失败'}
            </div>
          ) : null}
          {subscription && card.billingCycle !== null
            ? <BillingCycleRow cycle={card.billingCycle} now={now} />
            : null}
          {card.windows.map(window => (
            <WindowRow
              key={window.kind}
              window={window}
              thresholds={card.thresholds}
              now={now}
              fetchedAt={card.fetchedAt}
              periodPrefix={card.billingCycle === null ? '本周期' : '额度窗口'}
              // 「用不上」的两种来源，判据不同，不能混：
              //  ① 实测说整条通道调不动（上游拒绝）⇒ **所有**还有余量的周期都用不上
              //     ——这与是哪个周期空了无关，是账号级的拒绝；
              //  ② 只有读数（某个长周期空了）⇒ 仅**比它更短**的周期是死额度；
              //     更长的周期不受影响（周额度下周会重置，那时的月额度可能已翻新，不能一概判死）。
              unusable={spent.verdict?.source === 'probe' && spent.verdict.whole
                ? (windowExhausted(window) ? undefined : '')
                : (spent.block !== null
                    && window !== spent.block.window
                    && !windowExhausted(window)
                    && windowKindRank(window.kind) < windowKindRank(spent.block.window.kind)
                    ? spent.block.name
                    : undefined)}
            />
          ))}
          {card.balances.map(balance => (
            <BalanceRow key={balance.currency} balance={balance} />
          ))}
          {card.note !== null && card.note.length > 0 ? (
            <div className="szgtr-acct-note szgtr-acct-note-muted">{card.note}</div>
          ) : null}
        </div>
      ) : null}

      <footer className="szgtr-acct-foot">
        <span className="szgtr-muted">
          {card.fetchedAt === null
            ? (card.status === 'pending' ? '尚未取到数据' : '无数据')
            : `更新于 ${formatDateTime(card.fetchedAt)}（${formatAgo(card.fetchedAt, now)}）`}
          {card.tookMs === null ? '' : ` · 耗时 ${card.tookMs}ms`}
        </span>
        {card.channels.length > 0 ? (
          <span className="szgtr-muted" title={card.channelLabels.join(' / ')}>
            {card.channels.length} 条通道
          </span>
        ) : null}
      </footer>
    </article>
  )
}

/** 候选行的 props。 */
interface CandidateRowProps {
  /** 候选。 */
  candidate: AccountCandidate
  /** 布局操作在途。 */
  busy: boolean
  /** 添加（仅 `provider` 候选；`mode` 是用户在该行选定的卡片类型）。 */
  onAdd: (candidate: AccountCandidate, mode: AccountMode) => void
  /** 恢复（`hidden` 候选）。 */
  onRestore: (candidate: AccountCandidate) => void
}

/**
 * 添加面板 / 已删除区里的一行候选。
 *
 * 每行都必须带**建议理由**：适配器与凭据引用是推导出来的，用户能不能信任这条建议，
 * 取决于他能不能看懂「为什么是它」。
 * @param props - 候选与操作。
 * @returns 行元素。
 */
function CandidateRow({ candidate, busy, onAdd, onRestore }: CandidateRowProps): React.ReactElement {
  // 建议类型只是**初值**：用户在这里改掉的正是「这张卡算订阅还是算余额」。
  const [mode, setMode] = useState<AccountMode>(candidate.mode)
  const tag = candidate.kind === 'locked' ? '配置停用' : candidate.kind === 'hidden' ? '已删除' : '可添加'
  return (
    <div className="szgtr-candidate">
      <div className="szgtr-candidate-main">
        <div className="szgtr-candidate-title">
          <span className="szgtr-candidate-name">{candidate.name}</span>
          <span className={`szgtr-badge szgtr-badge-${candidate.kind}`}>{tag}</span>
          {candidate.queryable ? null : <span className="szgtr-badge" title="没有可用的查询接口：卡片只会显示名称与控制台入口">只能展示</span>}
          {candidate.relatedId !== null ? <span className="szgtr-badge" title={`与已显示的卡片「${candidate.relatedId}」同族`}>同族</span> : null}
        </div>
        <div className="szgtr-candidate-meta">
          <code>{candidate.channels.join(' / ') || candidate.id}</code>
          {candidate.credentialRefs.length + candidate.secretRefs.length > 0
            ? <span>· 凭据 {[...candidate.credentialRefs, ...candidate.secretRefs].join(' + ')}</span>
            : null}
        </div>
        <div className="szgtr-candidate-reason">{candidate.reason}</div>
      </div>
      <div className="szgtr-candidate-actions">
        {candidate.kind === 'provider' ? (
          <select
            className="szgtr-tool"
            value={mode}
            disabled={busy}
            aria-label={`${candidate.name} 的卡片类型`}
            onChange={(event) => { setMode(event.target.value as AccountMode) }}
          >
            <option value="subscription">{MODE_TEXT.subscription}</option>
            <option value="api">{MODE_TEXT.api}</option>
            <option value="mixed">{MODE_TEXT.mixed}</option>
          </select>
        ) : null}
        <button
          type="button"
          className="szgtr-btn szgtr-btn-small"
          disabled={!candidate.addable || busy}
          title={candidate.addable ? undefined : '该项在 accounts.json 里被停用：界面不越权改那份配置'}
          onClick={() => {
            if (candidate.kind === 'provider') onAdd(candidate, mode)
            else onRestore(candidate)
          }}
        >
          {candidate.kind === 'provider' ? '＋ 添加' : candidate.addable ? '恢复' : '不可恢复'}
        </button>
      </div>
    </div>
  )
}

/**
 * 手动添加表单：候选列表看不到的供应商，靠它兜底。
 *
 * 为什么必须有这一条：候选是**宿主按证据推导**出来的（路由配置 + 同族 + 同址），
 * 推导不出来的供应商仍然真实存在（第二家同厂商账号、别的配置命名空间下的路由、
 * 刚加进模型列表还没被识别的新通道）。没有手动入口，这些卡片就只能靠手改
 * `accounts.json`——而那正是本功能想替用户免掉的事。
 * @param props - 可选适配器、忙标志与提交回调。
 * @returns 表单元素（收在 `<details>` 里，不打扰主流程）。
 */
function ManualAddForm({ adapters, busy, onAdd }: {
  adapters: AdapterOption[]
  busy: boolean
  onAdd: (draft: AccountCardDraft) => void
}): React.ReactElement {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [mode, setMode] = useState<AccountMode>('subscription')
  const [adapter, setAdapter] = useState('none')
  const [credential, setCredential] = useState('')
  const [consoleUrl, setConsoleUrl] = useState('')
  const route = id.trim()
  /**
   * 提交草稿。
   * 凭据输入按空格/逗号/分号切分（AK/SK 型要填两个引用），空串不提交。
   */
  const submit = (): void => {
    if (route.length === 0) return
    const refs = credential.split(/[\s,;，；]+/u).map(item => item.trim()).filter(item => item.length > 0)
    onAdd({
      id: route,
      name: name.trim().length > 0 ? name.trim() : route,
      mode,
      adapter,
      channels: [route],
      credentialRefs: refs,
      consoleUrl: consoleUrl.trim().length > 0 ? consoleUrl.trim() : null,
    })
  }
  return (
    <details className="szgtr-manual">
      <summary>手动添加（候选里没有的供应商）</summary>
      <div className="szgtr-manual-form">
        <label className="szgtr-field">
          <span>路由 id *</span>
          <input
            value={id}
            placeholder="与模型列表里的供应商标识一致，如 deepseek-account"
            onChange={(event) => { setId(event.target.value) }}
          />
        </label>
        <label className="szgtr-field">
          <span>显示名</span>
          <input value={name} placeholder="留空就用路由 id" onChange={(event) => { setName(event.target.value) }} />
        </label>
        <label className="szgtr-field">
          <span>卡片类型</span>
          <select value={mode} onChange={(event) => { setMode(event.target.value as AccountMode) }}>
            <option value="subscription">{MODE_TEXT.subscription}</option>
            <option value="api">{MODE_TEXT.api}</option>
            <option value="mixed">{MODE_TEXT.mixed}</option>
          </select>
        </label>
        <label className="szgtr-field">
          <span>查询方式</span>
          <select value={adapter} onChange={(event) => { setAdapter(event.target.value) }}>
            {adapters.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        <label className="szgtr-field">
          <span>凭据引用</span>
          <input
            value={credential}
            placeholder="如 DEEPSEEK_API_KEY；AK/SK 型填两个，用空格分隔"
            onChange={(event) => { setCredential(event.target.value) }}
          />
        </label>
        <label className="szgtr-field">
          <span>控制台地址</span>
          <input value={consoleUrl} placeholder="https://…（可选）" onChange={(event) => { setConsoleUrl(event.target.value) }} />
        </label>
        <div className="szgtr-manual-foot">
          <button type="button" className="szgtr-btn" disabled={route.length === 0 || busy} onClick={submit}>
            ＋ 添加卡片
          </button>
          <span className="szgtr-muted">
            一个通道只能挂一张卡片；查询方式选了之后，凭据引用要先在「设置 → 模型与密钥」里配好才有数。
          </span>
        </div>
      </div>
    </details>
  )
}

/** 账户区块的 props。 */
export interface AccountSectionProps {
  /** 账户快照；未取到时为 null。 */
  data: AccountsData | null
  /** 链路错误（区别于单个账户的失败）。 */
  error: string | null
  /** 是否正在刷新账户。 */
  refreshing: boolean
  /** 刷新账户（触发供应商查询）。 */
  onRefresh: () => void
  /** 当前时间（相对时间文本用）。 */
  now: number
  /** 改卡片布局（删除 / 恢复 / 排序 / 新增 / 改名改类型 / 彻底删除 / 恢复默认）。 */
  onLayout: (op: AccountLayoutOp) => void
  /** 是否有一次布局操作在途。 */
  layoutBusy: boolean
  /** 最近一次布局操作的结果（成功说明或失败原因）。 */
  notice: string | null
  /** 最近一次**成功**取数的时刻；从未成功时为 null。 */
  updatedAt: number | null
  /** 下一次自动重试的时刻；没有排程时为 null。 */
  retryAt: number | null
  /** 最近一次刷新的账（真查了哪些、跳过了哪些）。 */
  lastRun: { refreshed: string[]; skipped: string[]; force: boolean } | null
}

/**
 * 账户与用量区块。
 * @param props - 账户快照、错误、刷新状态、刷新入口与卡片管理面。
 * @returns 区块元素。
 */
export function AccountSection({
  data, error, refreshing, onRefresh, now, onLayout, layoutBusy, notice, updatedAt, retryAt, lastRun,
}: AccountSectionProps): React.ReactElement {
  const [managing, setManaging] = useState(false)
  const [adding, setAdding] = useState(false)
  const [query, setQuery] = useState('')
  const [dragging, setDragging] = useState<string | null>(null)
  const [dropping, setDropping] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)

  const cards = data?.accounts ?? []
  const candidates = data?.candidates ?? []
  const layout = data?.layout ?? null
  const writable = layout?.writable ?? false
  const waiting = candidates.filter(candidate => candidate.kind === 'hidden' || candidate.kind === 'locked')
  const addable = candidates.filter(candidate => candidate.kind === 'provider')
  const keyword = query.trim().toLowerCase()
  const match = (candidate: AccountCandidate): boolean => keyword.length === 0
    || `${candidate.name} ${candidate.id} ${candidate.channelLabels.join(' ')}`.toLowerCase().includes(keyword)

  /**
   * 组内 id 列表。
   * @param group - 分组。
   * @returns 该组当前可见卡片的 id（顺序即展示顺序）。
   */
  const idsOf = (group: 'subscription' | 'api'): string[] => cards
    .filter(card => groupOf(card.mode) === group)
    .map(card => card.id)

  /**
   * 组内移动一张卡（提交的是整组排列，服务端会校验集合一致）。
   * @param card - 目标卡片。
   * @param delta - -1 上移 / 1 下移。
   */
  const move = (card: AccountCard, delta: -1 | 1): void => {
    const group = groupOf(card.mode)
    const ids = idsOf(group)
    const from = ids.indexOf(card.id)
    const to = from + delta
    if (from < 0 || to < 0 || to >= ids.length) return
    const next = [...ids]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    onLayout({ op: 'reorder', group, ids: next })
  }

  /**
   * 把正在拖动的卡片放到目标卡片的位置。
   *
   * 跨组拖动**直接忽略**：分组由卡片类型决定，只靠拖动改类型会让「动了一下顺序」
   * 顺手变成「这张卡的计费口径也变了」——那是下拉框该干的事。
   * @param target - 落点卡片。
   */
  const dropOn = (target: AccountCard): void => {
    const source = dragging
    setDragging(null)
    setDropping(null)
    if (source === null || source === target.id) return
    const sourceCard = cards.find(card => card.id === source)
    if (sourceCard === undefined || groupOf(sourceCard.mode) !== groupOf(target.mode)) return
    const group = groupOf(target.mode)
    const ids = idsOf(group)
    const from = ids.indexOf(source)
    const to = ids.indexOf(target.id)
    if (from < 0 || to < 0) return
    const next = [...ids]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    onLayout({ op: 'reorder', group, ids: next })
  }

  /**
   * 渲染一张卡（带管理面）。
   * @param card - 卡片。
   * @param index - 在本组内的序号。
   * @param total - 本组总数。
   * @returns 卡片元素。
   */
  const renderCard = (card: AccountCard, index: number, total: number): React.ReactElement => (
    <AccountCardView
      key={card.id}
      card={card}
      now={now}
      refreshing={refreshing || (data?.refreshing.includes(card.id) ?? false)}
      manage={managing ? {
        first: index === 0,
        last: index === total - 1,
        busy: layoutBusy,
        dragging: dragging === card.id,
        dropping: dropping === card.id && dragging !== null && dragging !== card.id,
        onMove: (delta) => { move(card, delta) },
        onHide: () => { onLayout({ op: 'hide', id: card.id }) },
        onRemove: () => { onLayout({ op: 'remove', id: card.id }) },
        onRename: (name) => { onLayout({ op: 'update', id: card.id, patch: { name } }) },
        onRetype: (mode) => { onLayout({ op: 'update', id: card.id, patch: { mode } }) },
        onDragStart: () => { setDragging(card.id) },
        onDragEnd: () => { setDragging(null); setDropping(null) },
        onDragOver: () => { setDropping(card.id) },
        onDrop: () => { dropOn(card) },
      } : null}
    />
  )

  const groups: Array<{ id: 'subscription' | 'api'; title: string; cards: AccountCard[] }> = [
    { id: 'subscription', title: '订阅额度', cards: cards.filter(card => groupOf(card.mode) === 'subscription') },
    { id: 'api', title: 'API 余额', cards: cards.filter(card => groupOf(card.mode) === 'api') },
  ]
  /** 布局文件上次写入的时刻（卡片管理面用；与「账户快照什么时候取的」是两件事）。 */
  const layoutUpdatedAt = layout?.updatedAt ?? null
  /** 最近一次刷新真查了 / 跳过了多少张卡（0 = 还没刷新过）。 */
  const refreshedCount = lastRun?.refreshed.length ?? 0
  const skippedCount = lastRun?.skipped.length ?? 0
  /** 自动重试倒计时（秒）；没有排程时为 null。 */
  const retryInSec = retryAt === null ? null : Math.max(1, Math.ceil((retryAt - now) / 1000))

  return (
    <section className="szgtr-accounts" aria-label="账户额度与余额">
      <header className="szgtr-accounts-head">
        <div className="szgtr-accounts-title">
          <h3>账户与用量</h3>
          <span className="szgtr-accounts-sub">
            账户数据来自供应商接口，不受下方时间范围筛选影响；本机用量是另一套口径。
            {managing ? ' 管理模式下可删除、上下移动、改名，或从现有供应商添加卡片。' : ''}
          </span>
        </div>
        {data === null || managing ? null : (
          <button
            type="button"
            className="szgtr-btn"
            onClick={() => { setManaging(true); setAdding(true) }}
            disabled={!writable}
            title={writable ? '新增 API 余额卡或订阅额度卡' : `布局文件不可写：${layout?.path ?? ''}`}
          >
            ＋ 新增卡片
          </button>
        )}
        {data === null ? null : (
          <button
            type="button"
            className={`szgtr-btn${managing ? ' szgtr-btn-active' : ''}`}
            onClick={() => { setManaging(value => !value) }}
            aria-pressed={managing}
            disabled={!writable && !managing}
            title={writable ? '删除 / 上下移动 / 添加卡片' : `布局文件不可写：${layout?.path ?? ''}`}
          >
            {managing ? '✓ 完成管理' : '⚙ 管理卡片'}
          </button>
        )}
        <button
          type="button"
          className="szgtr-btn"
          onClick={onRefresh}
          disabled={refreshing}
          aria-busy={refreshing}
        >
          {refreshing ? '⟳ 刷新中…' : '⟳ 刷新账户'}
        </button>
      </header>

      {/* 操作结果与配置诊断都走这一条 live 区域：屏幕阅读器会念出来，普通用户也看得见。 */}
      <div className="szgtr-acct-live" role="status" aria-live="polite">
        {notice !== null ? <div className="szgtr-acct-notice">{notice}</div> : null}
        {(data?.notices ?? []).map(text => <div key={text} className="szgtr-acct-notice szgtr-acct-notice-muted">{text}</div>)}
      </div>

      {/* 取数账目：什么时候取的、最近一次是真查了还是被宿主节流掉了——「没刷新」和
          「刷新了但供应商没给新值」是两件事，必须让用户一眼分得开。 */}
      {data === null ? null : (
        <div className="szgtr-accounts-meta" title={updatedAt === null ? '' : `上次成功取数：${formatDateTime(updatedAt)}`}>
          上次取数 {updatedAt === null ? '—' : formatAgo(updatedAt, now)}
          {refreshedCount + skippedCount === 0 ? '' : ` · 最近一次${lastRun?.force === true ? '手动' : '自动'}刷新：查 ${refreshedCount} 张 / 跳过 ${skippedCount} 张`}
          {skippedCount > 0 ? '（在宿主刷新间隔内，或该卡没有查询适配器）' : ''}
        </div>
      )}

      {/* 还没拿到任何快照时的空态：这里**必须**有话说。旧实现什么都不渲染，
          于是「首刷失败」在界面上长得和「这个插件坏了」一模一样。 */}
      {data === null ? (
        <div className={`szgtr-state${error === null ? '' : ' szgtr-state-error'}`} role="status" aria-live="polite">
          {error === null
            ? '正在查询供应商接口…（首次打开通常需要几秒；失败会自动重试）'
            : retryInSec === null
              ? '还没取到账户数据：自动重试用尽了，点右上角「刷新账户」立刻重查。'
              : `还没取到账户数据：${retryInSec} 秒后自动重试（也可以点右上角「刷新账户」立刻重查）。`}
        </div>
      ) : null}

      {error !== null ? <div className="szgtr-notice szgtr-notice-error">账户数据读取失败：{error}</div> : null}
      {data !== null && !writable ? (
        <div className="szgtr-hint">
          布局文件不可写，卡片管理已停用：<code>{layout?.path ?? '（未配置）'}</code>
        </div>
      ) : null}

      {managing && writable ? (
        <div className="szgtr-manage-bar">
          <div className="szgtr-manage-hint">
            改动即时保存到 <code>{layout?.path ?? ''}</code>
            {layoutUpdatedAt !== null ? `（上次写入 ${formatDateTime(Date.parse(layoutUpdatedAt))}）` : ''}
            ，每次写入前留一份 <code>.bak</code> 备份。
          </div>
          <div className="szgtr-manage-actions">
            <button
              type="button"
              className={`szgtr-btn${adding ? ' szgtr-btn-active' : ''}`}
              onClick={() => { setAdding(value => !value) }}
              aria-expanded={adding}
            >
              ＋ 添加卡片{addable.length > 0 ? `（${addable.length} 个可选）` : ''}
            </button>
            {confirmReset ? (
              <>
                <button
                  type="button"
                  className="szgtr-btn szgtr-btn-danger"
                  disabled={layoutBusy}
                  onClick={() => { setConfirmReset(false); onLayout({ op: 'reset' }) }}
                >
                  确认恢复默认
                </button>
                <button type="button" className="szgtr-btn" onClick={() => { setConfirmReset(false) }}>取消</button>
              </>
            ) : (
              <button
                type="button"
                className="szgtr-btn"
                disabled={layoutBusy}
                onClick={() => { setConfirmReset(true) }}
                title="清掉布局文件：顺序、隐藏与自定义卡片全部回到出厂状态"
              >
                ↺ 恢复默认
              </button>
            )}
          </div>
        </div>
      ) : null}

      {managing && adding ? (
        <div className="szgtr-add-panel" id="szgtr-add-panel">
          <div className="szgtr-add-head">
            <strong>从现有供应商添加卡片</strong>
            <input
              className="szgtr-add-search"
              type="search"
              value={query}
              placeholder="搜索路由名 / 供应商"
              aria-label="搜索可添加的供应商"
              onChange={(event) => { setQuery(event.target.value) }}
            />
            <span className="szgtr-muted">
              {addable.length} 个未建卡 · {waiting.length} 个已删除/停用
            </span>
          </div>
          {addable.filter(match).length === 0 ? (
            <div className="szgtr-state">
              {addable.length === 0
                ? '所有已配置的供应商都已经有卡片了；新增供应商（例如多账号订阅）之后这里会自动出现。'
                : '没有匹配的供应商。'}
            </div>
          ) : (
            <div className="szgtr-candidates">
              {addable.filter(match).map(candidate => (
                <CandidateRow
                  key={candidate.id}
                  candidate={candidate}
                  busy={layoutBusy}
                  onAdd={(target, mode) => {
                    onLayout({
                      op: 'add',
                      card: {
                        id: target.id,
                        name: target.name,
                        mode,
                        adapter: target.adapter,
                        channels: target.channels,
                        credentialRefs: target.credentialRefs,
                        secretRefs: target.secretRefs,
                        consoleUrl: target.consoleUrl,
                        note: target.note,
                        unsupportedReason: target.unsupportedReason,
                      },
                    })
                  }}
                  onRestore={(target) => { onLayout({ op: 'restore', id: target.id }) }}
                />
              ))}
            </div>
          )}
          <ManualAddForm
            adapters={data?.adapters ?? []}
            busy={layoutBusy}
            onAdd={(draft) => { onLayout({ op: 'add', card: draft }) }}
          />
        </div>
      ) : null}

      {managing && waiting.length > 0 ? (
        <div className="szgtr-hidden-shelf">
          <div className="szgtr-acct-group-title">已删除 / 已停用（{waiting.length}）</div>
          <div className="szgtr-candidates">
            {waiting.filter(match).map(candidate => (
              <CandidateRow
                key={candidate.id}
                candidate={candidate}
                busy={layoutBusy}
                onAdd={() => undefined}
                onRestore={(target) => { onLayout({ op: 'restore', id: target.id }) }}
              />
            ))}
          </div>
        </div>
      ) : null}

      {groups.map(group => (group.cards.length > 0 ? (
        <div className="szgtr-acct-group" key={group.id}>
          <div className="szgtr-acct-group-title">{group.title}（{group.cards.length}）</div>
          <div className="szgtr-acct-grid" role="list">
            {group.cards.map((card, index) => renderCard(card, index, group.cards.length))}
          </div>
        </div>
      ) : null))}

      {data !== null && cards.length === 0 ? (
        <div className="szgtr-state">
          {data.accounts.length === 0 && candidates.length === 0
            ? <>账户目录为空：检查 <code>{data.configPath}</code></>
            : '卡片都已被删除：点「管理卡片 → 添加卡片」把需要的加回来。'}
        </div>
      ) : null}

      <div className="szgtr-hint szgtr-accounts-foot">
        订阅费与超额费用以供应商账单为准；订阅周期之间不可相加，本机用量也不能反推账户余额。
      </div>
    </section>
  )
}
