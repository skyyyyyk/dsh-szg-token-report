/**
 * 模型可见工具：`token_report` —— 让 agent 自己就能回答「今天花了多少、花在哪」。
 *
 * 为什么要有这个工具：报表页是给人看的，但用户的问题常常直接抛给对话
 * （「今天用了多少 token」「哪个模型最贵」）。没有工具时只能靠人工打开页面；
 * 有了它，同一份口径在对话里直接可用，且数字与报表页**同源**（同一个聚合）。
 *
 * @module dsh-szg-token-report/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { AccountCard, ReportData, ReportRange, UsageBucket } from './protocol.ts'
import { normalizeRange } from './protocol.ts'
import { billingCycleInfo, cardQuotaVerdict, quotaBlock, windowCycleText, windowExhausted, windowKindRank, windowResetInfo } from './format.ts'
import type { AccountService } from './accounts/service.ts'
import type { ReportService } from './report.ts'

/** 大数缩写：1234567 → 1.23M。 */
function compact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(Math.round(value))
}

/** 金额格式：小额保留更多位，避免一片 ¥0.00。 */
function money(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (value === 0) return '¥0'
  const abs = Math.abs(value)
  if (abs < 0.01) return `¥${value.toFixed(4)}`
  if (abs < 1) return `¥${value.toFixed(3)}`
  return `¥${value.toFixed(2)}`
}

/** 一行用量摘要。 */
function line(label: string, bucket: UsageBucket): string {
  const hit = bucket.hitRate === null ? '—' : `${bucket.hitRate}%`
  return `- ${label}：调用 ${bucket.calls} 次 · token ${compact(bucket.total)}`
    + `（输入 ${compact(bucket.input)} / 输出 ${compact(bucket.output)} / 缓存命中 ${compact(bucket.cacheHit)}，命中率 ${hit}）`
    + ` · 估算按量费用 ${money(bucket.cost)} · 订阅用量参考价值 ${money(bucket.listCost)}`
}

/**
 * 按币种格式化金额：不把不同币种折算成一个数。
 * @param value - 金额。
 * @param currency - 币种（CNY / USD / credits）。
 * @returns 带币种符号的文本。
 */
function amount(value: number, currency: string): string {
  if (!Number.isFinite(value)) return '—'
  if (currency === 'CNY') return money(value)
  if (currency === 'USD') return `$${value === 0 ? '0' : value.toFixed(Math.abs(value) < 0.01 ? 4 : 2)}`
  return `${value} ${currency}`
}

/**
 * 按单位格式化额度：货币走 {@link amount}，非货币单位（AFP / 分钟 / credits）加后缀。
 * @param value - 额度。
 * @param unit - 单位；null 表示无单位。
 * @returns 文本。
 */
function quota(value: number, unit: string | null): string {
  if (!Number.isFinite(value)) return '—'
  if (unit === 'CNY' || unit === 'USD') return amount(value, unit)
  const abs = Math.abs(value)
  const text = value === 0 ? '0' : trimZeros(abs >= 100 ? value.toFixed(1) : abs >= 1 ? value.toFixed(2) : value.toFixed(abs >= 0.01 ? 3 : 5))
  return unit === null || unit.length === 0 ? text : `${text} ${unit}`
}

/**
 * 去掉小数末尾无意义的 0：`10000.0` → `10000`、`35.00` → `35`、`59.03` 不动。
 *
 * 只作用于非货币单位：货币在 {@link quota} 里已提前走 {@link amount}（钱保留两位小数才是惯例）。
 * @param text - 已定长格式化的小数文本。
 * @returns 去尾零后的文本。
 */
function trimZeros(text: string): string {
  return text.includes('.') ? text.replace(/\.?0+$/u, '') : text
}

/**
 * 周期的量文本（优先「已用 X / Y」，其次「剩余 X」，都没有则省略）。
 * @param window - 周期窗口。
 * @returns 文本；无可展示量时为空串。
 */
function windowAmount(window: AccountCard['windows'][number]): string {
  if (window.usedAmount !== null && window.totalAmount !== null) {
    return `（已用 ${quota(window.usedAmount, window.unit)} / ${quota(window.totalAmount, window.unit)}）`
  }
  if (window.remainingAmount !== null) return `（剩余 ${quota(window.remainingAmount, window.unit)}）`
  return ''
}

/**
 * 周期的「起止时间 + 剩余时长」文案（工具输出用，与报表卡片同一口径）。
 *
 * 起点优先用供应商下发值（Codex 窗口时长 / OpenDesign `windowStart`），其余按固定窗口长倒推；
 * 月度只能按月倒推并标「约」。两个时间都缺时留空，不猜。
 * @param window - 周期窗口。
 * @param now - 当前时间。
 * @param fetchedAt - 该卡片的取数时间（相对秒数换算绝对时刻用）。
 * @param periodPrefix - 起止行前缀（卡片另有计费周期时用「额度窗口」）。
 * @returns 文本（含前导分隔符）；无时间信息时为空串。
 */
function windowCycle(window: AccountCard['windows'][number], now: number, fetchedAt: number | null, periodPrefix: string): string {
  if (windowResetInfo(window, now, fetchedAt).state === 'awaiting') return ' · 等待供应商更新'
  const text = windowCycleText(window, now, fetchedAt, periodPrefix)
  return text.length === 0 ? '' : ` · ${text}`
}

/**
 * 把一个账户折算成一行文本（额度/余额口径与报表严格分开）。
 * @param card - 账户卡片。
 * @param now - 当前时间（重置倒计时用）。
 * @returns Markdown 行。
 */
function accountLine(card: AccountCard, now: number): string {
  const mode = card.mode === 'subscription' ? '订阅' : card.mode === 'api' ? 'API' : '订阅+API'
  const head = `- ${card.name}（${mode}）`
  if (card.status === 'unsupported') return `${head}：暂不支持查询（${card.message ?? '无可用接口'}）`
  if (card.status === 'unconfigured') {
    // OAuth 类账户要做的是「去登录」，密钥类才是「去填 Key」——提示必须区分，否则用户找不到出路。
    const where = card.recordKey === null
      ? `凭据 ${[...card.credentialRefs, ...card.secretRefs].join(' / ') || '—'}`
      : `授权记录 ${card.recordKey}（完成登录后自动生效）`
    return `${head}：未配置——${where}`
  }
  const stale = card.status === 'stale' ? '（上次数据）' : ''
  // 套餐计费周期（账单周期）与额度窗口分开写：前者回答「套餐买到哪天」，
  // 后者回答「额度何时重置」——OpenDesign 的 PLUS 按月、Design Plan 窗口按 7 天滚动。
  const billing = card.billingCycle === null ? '' : (() => {
    const info = billingCycleInfo(card.billingCycle, now)
    // 剩余时长必须与续费状态一起读：`剩 10 天 · 到期不续` 与 `剩 10 天`（到期会续）是两种处境。
    const status = info.expired ? '已到期' : `剩 ${info.remaining}`
    const renewal = info.cancelAtPeriodEnd === true ? ' · 到期不续' : ''
    return `计费周期 ${info.period}（${status}${renewal}）；`
  })()
  if (card.windows.length > 0) {
    // 卡片另有计费周期时，窗口起止行改叫「额度窗口」，避免两个周期都叫「本周期」。
    const periodPrefix = card.billingCycle === null ? '本周期' : '额度窗口'
    // 卡住这张卡的额度：读数是「最长的那条用尽周期」，实测是「上游直接拒绝」。
    // 判据与报表卡片同源（format.cardQuotaVerdict），否则会出现「页面贴了标签、对话里却说过剩」。
    const block = card.mode === 'api' ? null : quotaBlock(card.windows)
    const quota = cardQuotaVerdict(card.windows, card.exhaustion, card.mode)
    const probed = quota !== null && quota.source !== 'reading'
    const parts = card.windows.map((window) => {
      const rest = window.percentRemaining === null ? '—' : `${window.percentRemaining}%`
      const limited = windowExhausted(window) ? '（已用完）' : ''
      const dead = windowExhausted(window)
        ? ''
        : probed
          // 实测拒绝是**账号级**的：不论哪个周期空了，此刻所有余量都调不动。
          ? '（额度已用完，本期余量用不上）'
          : block !== null && window !== block.window && windowKindRank(window.kind) < windowKindRank(block.window.kind)
            ? `（${block.name}额度已用完，本期余量用不上）`
            : ''
      return `${window.label}剩余 ${rest}${windowAmount(window)}${limited}${dead}${windowCycle(window, now, card.fetchedAt, periodPrefix)}`
    })
    // 结论写在行首：这一句是给人一眼看到的，不能只埋在单个周期后面。
    const verdict = quota === null
      ? ''
      : probed
        ? `${quota.text}（实测确认当前调不动，与周期剩余量无关）；`
        : quota.whole
          ? `${quota.text}（整卡在重置前不可用）；`
          : ''
    return `${head}${stale}：${billing}${verdict}${parts.join('；')}`
  }
  if (card.balances.length > 0) {
    const parts = card.balances.map((balance) => {
      const available = balance.available === null ? '账户余额不可得' : `可用 ${amount(balance.available, balance.currency)}`
      const detail: string[] = []
      if (balance.toppedUp !== null) detail.push(`充值 ${amount(balance.toppedUp, balance.currency)}`)
      if (balance.granted !== null) detail.push(`赠送 ${amount(balance.granted, balance.currency)}`)
      if (balance.keyLimitRemaining !== null) detail.push(`Key 剩余限额 ${amount(balance.keyLimitRemaining, balance.currency)}（≠ 账户余额）`)
      if (balance.usable === false) detail.push('账户已不可用（余额不足）')
      return `${available}${detail.length > 0 ? `（${detail.join(' / ')}）` : ''}`
    })
    return `${head}${stale}：${billing}${parts.join('；')}`
  }
  if (card.status === 'forbidden') return `${head}：${card.message ?? '当前凭据没有查询权限'}`
  if (card.status === 'throttled') return `${head}：被限流，稍后刷新`
  return `${head}：${card.message ?? '尚未取到数据'}`
}

/**
 * 账户额度/余额段落（与上面的本机用量严格分开）。
 * @param cards - 账户卡片。
 * @param now - 当前时间（重置倒计时用；缺省取系统时间）。
 * @param hidden - 被布局删除（隐藏）的卡片数；>0 时补一句，避免「对话里少了一张卡」看起来像丢了数据。
 * @returns Markdown 行；无账户时为空数组。
 */
export function renderAccountsText(cards: readonly AccountCard[], now = Date.now(), hidden = 0): string[] {
  if (cards.length === 0) return []
  const lines = ['', '### 账户额度 / 余额（来自供应商接口，非本机统计）']
  for (const card of cards) lines.push(accountLine(card, now))
  if (hidden > 0) lines.push(`_（另有 ${hidden} 张卡片在报表页被删除，可在「管理卡片 → 已删除」里恢复；顺序与显隐以报表页为准。）_`)
  lines.push('_订阅费与超额费用以供应商账单为准；本机数字是估算，不能反推账户余额。_')
  return lines
}

/**
 * 把报表折成一段 Markdown（对话里可直接读）。
 * @param data - 报表数据。
 * @param models - 明细展示条数上限。
 * @param accounts - 账户卡片（可选：带则追加额度/余额段）。
 * @param hiddenAccounts - 被隐藏的卡片数（随账户段一起说明）。
 * @returns Markdown 文本。
 */
export function renderReportText(data: ReportData, models = 8, accounts: readonly AccountCard[] = [], hiddenAccounts = 0): string {
  const lines: string[] = []
  const windowLabel = data.range === 'today' ? '今日' : data.range === '7d' ? '近 7 天' : data.range === '30d' ? '近 30 天' : '全部时间'
  lines.push(`## Token 用量 · ${windowLabel}`)
  lines.push(line('窗口内', data.window))
  if (data.range !== 'today') lines.push(line('今日', data.today))
  lines.push(line('累计', data.totals))
  if (data.month.calls > 0 && data.range !== '30d') lines.push(line('本月', data.month))
  lines.push('_本段是本机估算：估算按量费用与实际账单可能不同，订阅通道的参考价值不等于实际支出。_')

  lines.push(...renderAccountsText(accounts, Date.now(), hiddenAccounts))

  const top = data.models.slice(0, models)
  if (top.length > 0) {
    lines.push('', `### 按模型（前 ${top.length} / 共 ${data.models.length}）`)
    lines.push('| 通道 | 模型 | 调用 | token | 命中率 | 估算按量费用 | 订阅用量参考价值 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const model of top) {
      lines.push(`| ${model.providerLabel} | ${model.model} | ${model.calls} | ${compact(model.total)}`
        + ` | ${model.hitRate === null ? '—' : `${model.hitRate}%`} | ${money(model.cost)} | ${money(model.listCost)} |`)
    }
  }

  if (data.providers.length > 1) {
    lines.push('', '### 按通道')
    for (const provider of data.providers) {
      lines.push(`- ${provider.providerLabel}（${provider.billingMode === 'subscription' ? '订阅内' : provider.billingMode === 'unpriced' ? '未登记' : '按量'}）`
        + `：${provider.calls} 次 · ${compact(provider.total)} token · 估算按量费用 ${money(provider.cost)} · 订阅用量参考价值 ${money(provider.listCost)}`)
    }
  }

  if (data.sources.length > 1) {
    const tools = data.sources.filter(source => source.source !== 'llm')
    if (tools.length > 0) {
      lines.push('', '### 工具类调用')
      for (const source of tools) {
        lines.push(`- ${source.label}：${source.calls} 次${source.units > 0 ? ` · ${source.units} ${source.unitKind || '单元'}` : ''} · 估算按量费用 ${money(source.cost)}`)
      }
    }
  }

  if (data.unpriced.length > 0) {
    lines.push('', '### ⚠ 未登记价格（金额无法估算）')
    for (const row of data.unpriced.slice(0, 10)) {
      lines.push(`- ${row.providerLabel} :: ${row.model}（${row.calls} 次 / ${compact(row.tokens)} token）`)
    }
    lines.push('修复：报表页「一键同步价格」，或把覆盖片段写进价格覆盖文件。')
  }

  const scanText = data.index.cached ? '（缓存命中）' : `（本次扫描 ${data.index.tookMs}ms）`
  const badText = data.index.badLines > 0 ? ` / 跳过坏行 ${data.index.badLines}` : ''
  lines.push('', `_索引：${data.index.logs} 个日志 / ${data.index.events} 事件 / ${data.index.rows} 条用量`
    + scanText
    + badText + '_')
  return lines.join('\n')
}

/**
 * 注册 `token_report` 工具。
 * @param ctx - 插件上下文（需已注入 `tools`）。
 * @param service - 报表服务。
 * @param accounts - 账户服务（额度/余额段）。
 */
export function registerTokenReportTool(ctx: Context, service: ReportService, accounts: AccountService): void {
  ctx.tools.register(defineTool({
    name: 'token_report',
    description: '查询本机 token 用量与花费，以及各供应商账户的剩余额度/余额。'
      + '用户问「今天花了多少钱」「用了多少 token」「哪个模型最贵」「有没有未计价的模型」'
      + '「OpenCode Go / Command Code / 方舟 Agent Plan / Codex 订阅还剩多少额度」「DeepSeek / Kimi / 智谱 / OpenRouter / Ollama 还有多少余额」时用它，'
      + '而不是让用户自己去看报表页。'
      + '金额口径：本机数字是估算——估算按量费用按按量通道与人工覆盖价计算，订阅通道另有按标价折算的「订阅用量参考价值」，'
      + '订阅费与超额费用以供应商账单为准。额度/余额来自供应商接口（未配置凭据或供应商不提供接口时如实说明），'
      + '不能用本机用量反推账户余额；本机统计也不是全账户额度。'
      + '注意：订阅类账户的多个周期（滚动 / 每日 / 每周 / 每月）由同一批请求共同消耗，不能相加；'
      + '方舟的 AFP 是套餐积分、不是金额，火山引擎账号余额与方舟套餐额度也是两个口径。',
    parameters: {
      range: {
        type: 'string',
        description: '时间窗口：today（默认）/ 7d / 30d / all',
      },
      models: {
        type: 'number',
        description: '按模型明细展示条数（默认 8，最多 30）',
      },
      accounts: {
        type: 'boolean',
        description: '是否附上账户额度/余额段（默认 true；额度数据是最近一次查询的缓存，不触发新的供应商请求）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const range: ReportRange = normalizeRange(typeof args.range === 'string' ? args.range : null)
      const limit = typeof args.models === 'number' && args.models > 0 ? Math.min(Math.trunc(args.models), 30) : 8
      const withAccounts = args.accounts !== false
      const data = await service.report({ range })
      // 账户段的顺序与显隐由报表页的布局决定（同一份快照），隐藏几张也如实说明——
      // 否则「报表页删掉了一张卡、对话里也少了一段」看起来像数据丢了。
      const snapshot = withAccounts ? await accounts.snapshot() : null
      return renderReportText(data, limit, snapshot?.accounts ?? [], snapshot?.layout.hiddenCount ?? 0)
    },
  }))
}
