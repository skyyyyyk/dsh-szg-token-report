/**
 * 时之光 Token 用量报表 · 主界面页面（浏览器半边）。
 *
 * 迁移自 szg `gui/static/report.js` 的报表面板（KPI / 今日 / 洞察 / 未计价预警 / 按模型明细 /
 * 日趋势 / 24h 分布 / 周趋势 / 会话分布 / CSV 导出），并做三处改造：
 *  - 数据来自宿主 `/szg-token-report/report`（服务端聚合），组件不做任何计算口径；
 *  - 图表用内联 SVG 与 CSS 柱状（零依赖、跟随主题 token）；
 *  - 新增「按通道」维度与「实际支出 / 标价价值 / 缓存节省」的分列口径——
 *    订阅套餐通道的支出为 0 但价值照算，一眼能看出用量规模而不是一片 ¥0。
 *
 * 宿主槽位：**主界面左侧栏「用量报表」主页面**（`main`，key = `szg-token-report-panel`，
 * 与 `sidebar.panellist` 的条目 id 逐字一致）。此前挂在 `settings.section`，2026-10-14
 * 按用户口径移到主界面、排在「模型管理」下方——`main` 槽是整幅页面，**不提供内边距与
 * 滚动**，所以页面根元素 `.szgtr-root` 自己拥有这两样（与「模型管理」同一契约）。
 *
 * @module dsh-szg-token-report/client
 */

import type { HostObservable, InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// 类型副作用：拉入 ui-layout 的 SlotMap 合并（`main` 槽由 ui-layout 声明）。
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { formatAgo, formatDateTime, formatDelta, formatInt, formatMoney, formatRate, formatShortDate, formatTokens } from '../format.ts'
import { REPORT_CSV_ROUTE, type AccountLayoutOp, type DayBucket, type HourBucket, type ModelBucket, type ReportRange, type UsageBucket } from '../protocol.ts'
import { AccountSection } from './AccountCards.tsx'
import type { AccountsLinkState } from './accounts-link.ts'
import type { ReportLinkState } from './link.ts'
import './report.css'

/** 报表页注入给组件的业务面（`apply` 的 inject 工厂产出）。 */
export interface TokenReportInjected {
  /** 链路状态（裸 observable → 渲染器绑成 `useReportState` / `useAccountsState`）。 */
  hooks: {
    reportState: HostObservable<ReportLinkState>
    accountsState: HostObservable<AccountsLinkState>
  }
  /** 切换窗口（只影响本机用量分析）。 */
  reportRange: (range: ReportRange) => void
  /** 强制重建索引（不触发账户查询）。 */
  reportRefresh: () => void
  /** 一键同步价格。 */
  reportSyncPricing: () => void
  /**
   * 刷新账户额度/余额。
   * @param force - true = 越过宿主的最小刷新间隔。
   */
  accountsRefresh: (force: boolean) => void
  /**
   * 改卡片布局（删除 / 恢复 / 上下移动 / 从现有供应商添加 / 改名改类型 / 彻底删除 / 恢复默认）。
   *
   * 与 {@link accountsRefresh} 的关键差别：**不打供应商接口**——只写布局文件并回一份新快照，
   * 因此连点排序不会顺手把上游额度查一遍。
   */
  accountsLayout: (op: AccountLayoutOp) => void
}

/** 窗口选项。 */
const RANGES: Array<{ id: ReportRange; label: string }> = [
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'all', label: '全部' },
]

/** 模型颜色（按序循环，与表格圆点对应）。 */
const MODEL_COLORS = ['#4f8cff', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#06b6d4', '#ec4899', '#84cc16']

/**
 * 一张 KPI 卡。
 * @param props - 值、标题、语气。
 * @returns KPI 元素。
 */
function Kpi({ value, label, tone, hint }: { value: string; label: string; tone?: 'accent' | 'saved'; hint?: string }): React.ReactElement {
  return (
    <div className={`szgtr-kpi${tone === undefined ? '' : ` szgtr-kpi-${tone}`}`}>
      <div className="szgtr-kpi-value">{value}</div>
      <div className="szgtr-kpi-label">{label}</div>
      {hint !== undefined && hint.length > 0 ? <div className="szgtr-kpi-hint">{hint}</div> : null}
    </div>
  )
}

/**
 * 单行用量摘要（今日 / 累计共用）。
 * @param props - 标题、桶、可选的环比来源。
 * @returns 摘要行元素。
 */
function BucketLine({ label, bucket, previous }: {
  label: string
  bucket: UsageBucket
  previous?: UsageBucket | null
}): React.ReactElement {
  const costDelta = previous == null ? '' : formatDelta(bucket.cost, previous.cost)
  return (
    <div className="szgtr-bucket-line">
      <span className="szgtr-bucket-label">{label}</span>
      <span className="szgtr-bucket-item"><b>{formatMoney(bucket.cost)}</b> 支出{costDelta.length > 0 ? <span className="szgtr-delta">{costDelta}</span> : null}</span>
      <span className="szgtr-bucket-item">{formatTokens(bucket.total)} token</span>
      <span className="szgtr-bucket-item">{formatInt(bucket.calls)} 次调用</span>
      <span className="szgtr-bucket-item">命中 {formatRate(bucket.hitRate)}</span>
      {bucket.saved > 0 ? <span className="szgtr-bucket-item szgtr-saved">省 {formatMoney(bucket.saved)}</span> : null}
    </div>
  )
}

/**
 * 每日趋势图（SVG：柱子 = token，折线 = 每日支出）。
 * @param props - 按天数据。
 * @returns 图表元素；数据不足 2 天时返回 null。
 */
function DayChart({ days }: { days: DayBucket[] }): React.ReactElement | null {
  if (days.length < 2) return null
  const maxTokens = Math.max(1, ...days.map(day => day.total))
  const maxCost = Math.max(1e-6, ...days.map(day => day.cost))
  const width = 720
  const height = 150
  const padX = 6
  const step = (width - padX * 2) / days.length
  const barWidth = Math.max(2, step * 0.62)
  const points = days.map((day, index) => {
    const x = padX + step * index + step / 2
    const y = height - 24 - (day.cost / maxCost) * (height - 44)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  return (
    <svg className="szgtr-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="每日 token 与支出趋势">
      {days.map((day, index) => {
        const barHeight = Math.max(2, (day.total / maxTokens) * (height - 44))
        const x = padX + step * index + (step - barWidth) / 2
        return (
          <rect
            key={day.date}
            className="szgtr-bar"
            x={x.toFixed(1)}
            y={(height - 24 - barHeight).toFixed(1)}
            width={barWidth.toFixed(1)}
            height={barHeight.toFixed(1)}
            rx="2"
          >
            <title>{`${day.date} · ${formatTokens(day.total)} token · ${formatMoney(day.cost)} · ${day.calls} 次`}</title>
          </rect>
        )
      })}
      <polyline className="szgtr-cost-line" points={points.join(' ')} />
      {days.map((day, index) => {
        const x = padX + step * index + step / 2
        const y = height - 24 - (day.cost / maxCost) * (height - 44)
        return <circle key={`dot-${day.date}`} className="szgtr-cost-dot" cx={x.toFixed(1)} cy={y.toFixed(1)} r="2.4">
          <title>{`${day.date} · ${formatMoney(day.cost)}`}</title>
        </circle>
      })}
    </svg>
  )
}

/**
 * 小时分布柱状（24 根，高峰段标红）。
 * @param props - 24 小时桶。
 * @returns 柱状元素。
 */
function HourBars({ hours }: { hours: HourBucket[] }): React.ReactElement | null {
  const buckets = hours
  if (buckets.length === 0) return null
  const max = Math.max(1, ...buckets.map(bucket => bucket.total))
  return (
    <div className="szgtr-hours">
      {buckets.map((bucket) => {
        const peak = (bucket.hour >= 9 && bucket.hour < 12) || (bucket.hour >= 14 && bucket.hour < 18)
        const height = Math.max(2, Math.round((bucket.total / max) * 100))
        return (
          <div key={bucket.hour} className={`szgtr-hour${peak ? ' szgtr-hour-peak' : ''}`}>
            <div className="szgtr-hour-bar" style={{ height: `${height}%` }} />
            <span className="szgtr-hour-label">{String(bucket.hour).padStart(2, '0')}</span>
            <title>{`${bucket.hour}:00 · ${formatTokens(bucket.total)} token · ${bucket.calls} 次`}</title>
          </div>
        )
      })}
    </div>
  )
}

/**
 * 按模型明细表。
 * @param props - 模型行。
 * @returns 表格元素。
 */
function ModelTable({ models }: { models: ModelBucket[] }): React.ReactElement | null {
  if (models.length === 0) return null
  return (
    <div className="szgtr-table-wrap">
      <table className="szgtr-table">
        <thead>
          <tr>
            <th>模型</th><th>通道</th><th>调用</th><th>输入</th><th>输出</th><th>缓存命中</th>
            <th>命中率</th><th>估算按量费用</th><th>订阅用量参考价值</th><th>节省</th><th>单价</th>
          </tr>
        </thead>
        <tbody>
          {models.map((model, index) => (
            <tr key={`${model.provider}::${model.model}`}>
              <td className="szgtr-cell-model">
                <span className="szgtr-dot" style={{ background: MODEL_COLORS[index % MODEL_COLORS.length] }} />
                <span title={model.model}>{model.model}</span>
                {model.billingMode === 'unpriced' ? <span className="szgtr-unpriced" title="未登记价格">?</span> : null}
              </td>
              <td><span className="szgtr-provider" title={model.providerLabel}>{model.providerLabel}</span></td>
              <td>{formatInt(model.calls)}</td>
              <td>{formatInt(model.input)}</td>
              <td>{formatInt(model.output)}</td>
              <td>{formatInt(model.cacheHit)}</td>
              <td>{formatRate(model.hitRate)}</td>
              <td className="szgtr-money">{formatMoney(model.cost)}</td>
              <td className="szgtr-money szgtr-muted">{formatMoney(model.listCost)}</td>
              <td className="szgtr-money szgtr-saved">{model.saved > 0 ? formatMoney(model.saved) : '—'}</td>
              <td className="szgtr-price" title={model.note ?? ''}>{model.priceText}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * 用量报表主界面页面。
 * @param props - 主区标准 props + 本插件注入的数据面。
 * @returns 页面元素。
 */
export function TokenReport({
  useReportState, useAccountsState, reportRange, reportRefresh, reportSyncPricing, accountsRefresh, accountsLayout,
}: PropsRuntime<'main'> & InjectFace<TokenReportInjected>): React.ReactElement {
  const state = useReportState(value => value)
  const accountsState = useAccountsState(value => value)
  const { data, status, error, range, refreshing, syncing, notice } = state

  // 账户区块与下面的本机分析在数据口径上分开，所以它先渲染、且不受报表加载状态影响。
  const accountsSection = (
    <AccountSection
      data={accountsState.data}
      error={accountsState.error}
      refreshing={accountsState.refreshing}
      onRefresh={() => { accountsRefresh(true) }}
      now={Date.now()}
      onLayout={accountsLayout}
      layoutBusy={accountsState.layoutBusy}
      notice={accountsState.notice}
      updatedAt={accountsState.lastSuccessAt}
      retryAt={accountsState.retryAt}
      lastRun={accountsState.lastRun}
    />
  )

  const header = (
    <header className="szgtr-head">
      <div className="szgtr-head-title">
        <h2>本机用量分析</h2>
        <span className="szgtr-head-sub">
          {data === null
            ? '数据来自 dsh 会话日志'
            : `索引：${data.index.logs} 个日志 / ${data.index.events} 事件 / ${data.index.rows} 条用量 · ${data.index.cached ? '缓存命中' : `扫描 ${data.index.tookMs}ms`} · ${formatAgo(data.index.generatedAt, Date.now())}`}
        </span>
      </div>
      <div className="szgtr-ranges">
        {RANGES.map(item => (
          <button
            key={item.id}
            type="button"
            className={`szgtr-range${item.id === range ? ' szgtr-range-active' : ''}`}
            aria-pressed={item.id === range}
            onClick={() => { reportRange(item.id) }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="szgtr-actions">
        <button type="button" className="szgtr-btn" onClick={reportSyncPricing} disabled={syncing}>
          {syncing ? '⟳ 同步中…' : '⟳ 同步价格'}
        </button>
        <button type="button" className="szgtr-btn" onClick={reportRefresh} disabled={refreshing}>
          {refreshing ? '重建中…' : '重建索引'}
        </button>
        <a className="szgtr-btn szgtr-btn-link" href={`${REPORT_CSV_ROUTE}?range=${range}`} download>导出 CSV</a>
      </div>
    </header>
  )

  if (data === null) {
    return (
      <div className="szgtr-root">
        {accountsSection}
        {header}
        <div className={`szgtr-state${status === 'error' ? ' szgtr-state-error' : ''}`} aria-live="polite">
          {status === 'error' ? `加载失败：${error ?? '未知错误'}` : '正在读取会话日志…'}
        </div>
      </div>
    )
  }

  const toolSources = data.sources.filter(source => source.source !== 'llm')
  const unpricedTotal = data.unpriced.reduce((sum, row) => sum + row.calls, 0)

  return (
    <div className="szgtr-root">
      {accountsSection}
      {header}
      {notice !== null ? <div className="szgtr-notice">{notice}</div> : null}
      {error !== null ? <div className="szgtr-notice szgtr-notice-error">刷新失败（显示上次结果）：{error}</div> : null}

      <section className="szgtr-kpis">
        <Kpi value={formatMoney(data.window.cost)} label={`${RANGES.find(item => item.id === range)?.label ?? ''}估算按量费用`} tone="accent" />
        <Kpi value={formatTokens(data.window.total)} label="Token" hint={`输入 ${formatTokens(data.window.input)} / 输出 ${formatTokens(data.window.output)}`} />
        <Kpi value={formatInt(data.window.calls)} label="模型调用" />
        <Kpi value={formatRate(data.window.hitRate)} label="缓存命中率" />
        <Kpi value={formatMoney(data.window.listCost)} label="订阅用量参考价值" hint="按标价折算，不是实际支出" />
        <Kpi value={formatMoney(data.window.saved)} label="缓存节省" tone="saved" />
      </section>

      <div className="szgtr-hint szgtr-billing-hint">
        口径说明：本机统计只反映这台机器上的调用——「估算按量费用」按按量通道与人工覆盖价计算，
        「订阅用量参考价值」是订阅通道按标价折算的规模参考；订阅费与超额费用以供应商账单为准。
      </div>

      <section className="szgtr-card">
        <BucketLine label="今日" bucket={data.today} previous={data.yesterday} />
        <BucketLine label="本月" bucket={data.month} />
        <BucketLine label="累计" bucket={data.totals} />
        {data.today.peakTokens > 0 ? (
          <div className="szgtr-hint">⚡ 今日高峰段（工作日 9-12 / 14-18，DeepSeek 价 ×2）：{formatTokens(data.today.peakTokens)} token</div>
        ) : null}
      </section>

      {unpricedTotal > 0 ? (
        <section className="szgtr-card szgtr-warn">
          <div className="szgtr-card-title">⚠ 未登记价格（{data.unpriced.length} 个组合 / {formatInt(unpricedTotal)} 次调用）</div>
          <ul className="szgtr-unpriced-list">
            {data.unpriced.slice(0, 8).map(row => (
              <li key={`${row.provider}::${row.model}`}>
                <code>{row.providerLabel} :: {row.model}</code>
                <span className="szgtr-muted">{formatInt(row.calls)} 次 · {formatTokens(row.tokens)} token</span>
              </li>
            ))}
          </ul>
          <div className="szgtr-hint">点「⟳ 同步价格」自动补价（OpenRouter 公开价折算），或把下面的片段写进 <code>{data.pricing.path}</code>：</div>
          <pre className="szgtr-pre">{`{\n  "pricing": {\n${data.unpriced.slice(0, 3).map(row => `    ${row.suggestion}`).join(',\n')}\n  }\n}`}</pre>
        </section>
      ) : (
        <section className="szgtr-card szgtr-ok">
          <div className="szgtr-card-title">✔ 使用中的模型都已登记价格</div>
          <div className="szgtr-hint">
            覆盖表：<code>{data.pricing.path}</code>
            {data.pricing.updatedAt === null ? '（暂无覆盖条目）' : `（更新于 ${formatDateTime(Date.parse(data.pricing.updatedAt))}）`}
            {' '}· 出厂表 {data.pricing.builtinEntries} 条 / 覆盖 {data.pricing.entries} 条
          </div>
        </section>
      )}

      {data.providers.length > 0 ? (
        <section className="szgtr-card">
          <div className="szgtr-card-title">按通道</div>
          <div className="szgtr-provider-list">
            {data.providers.map(provider => (
              <div key={provider.provider} className="szgtr-provider-row">
                <span className={`szgtr-tag szgtr-tag-${provider.billingMode}`}>
                  {provider.billingMode === 'subscription' ? '订阅内' : provider.billingMode === 'unpriced' ? '未登记' : '按量'}
                </span>
                <span className="szgtr-provider-name" title={provider.provider}>{provider.providerLabel}</span>
                <span className="szgtr-muted">{formatInt(provider.calls)} 次 · {formatTokens(provider.total)} token</span>
                <span className="szgtr-money">{formatMoney(provider.cost)}</span>
                <span className="szgtr-money szgtr-muted">参考价值 {formatMoney(provider.listCost)}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section className="szgtr-card">
        <div className="szgtr-card-title">按模型（{data.models.length}）</div>
        <ModelTable models={data.models} />
      </section>

      <section className="szgtr-card">
        <div className="szgtr-card-title">每日趋势（柱 = token，线 = 支出）</div>
        <DayChart days={data.days} />
        <div className="szgtr-hint">{data.days.length > 0 ? `${data.days[0]?.date ?? ''} ~ ${data.days[data.days.length - 1]?.date ?? ''}` : '暂无数据'}</div>
      </section>

      <section className="szgtr-card">
        <div className="szgtr-card-title">24 小时分布（高峰段标红）</div>
        <HourBars hours={data.hours} />
      </section>

      {data.weeks.length > 1 ? (
        <section className="szgtr-card">
          <div className="szgtr-card-title">周趋势</div>
          <div className="szgtr-weeks">
            {data.weeks.map((week) => {
              const max = Math.max(1, ...data.weeks.map(item => item.total))
              return (
                <div key={week.week} className="szgtr-week">
                  <div className="szgtr-week-bar" style={{ height: `${Math.max(2, Math.round((week.total / max) * 100))}%` }} />
                  <span className="szgtr-week-label">{formatShortDate(week.week)}</span>
                  <title>{`${week.week} 起 · ${formatTokens(week.total)} token · ${formatMoney(week.cost)}`}</title>
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      {toolSources.length > 0 ? (
        <section className="szgtr-card">
          <div className="szgtr-card-title">工具类调用（主对话之外）</div>
          <div className="szgtr-sources">
            {toolSources.map(source => (
              <div key={source.source} className="szgtr-source">
                <span className="szgtr-source-name">{source.label}</span>
                <span className="szgtr-muted">
                  {formatInt(source.calls)} 次
                  {source.units > 0 ? ` · ${source.units} ${source.unitKind || '单元'}` : ''}
                </span>
                <span className="szgtr-money">{formatMoney(source.cost)}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {data.sessions.length > 0 ? (
        <section className="szgtr-card">
          <div className="szgtr-card-title">会话分布（Top {data.sessions.length}）</div>
          <div className="szgtr-sessions">
            {data.sessions.map((session) => {
              const max = Math.max(1, ...data.sessions.map(item => item.total))
              return (
                <div key={session.sessionId} className="szgtr-session">
                  <span className="szgtr-session-id" title={session.sessionId}>{session.sessionId.slice(0, 8)}</span>
                  <span className="szgtr-session-bar">
                    <i style={{ width: `${Math.max(2, Math.round((session.total / max) * 100))}%` }} />
                  </span>
                  <span className="szgtr-muted">{formatTokens(session.total)} · {formatInt(session.calls)} 次</span>
                  <span className="szgtr-money">{formatMoney(session.cost)}</span>
                  <span className="szgtr-muted szgtr-session-time" title={`${formatDateTime(session.firstTs)} ~ ${formatDateTime(session.lastTs)}`}>
                    {formatAgo(session.lastTs, Date.now())}
                  </span>
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      <footer className="szgtr-foot">
        <span>会话日志：<code>{data.index.sessionsRoot}</code></span>
        {data.index.badLines > 0 ? <span className="szgtr-muted">· 跳过坏行 {data.index.badLines}</span> : null}
        {data.index.failed.length > 0 ? <span className="szgtr-warn-text">· {data.index.failed.length} 个会话读取失败</span> : null}
        <span className="szgtr-muted">· 数据每分钟自动刷新</span>
      </footer>
    </div>
  )
}
