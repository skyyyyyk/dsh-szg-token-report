/**
 * HTTP 路由：报表数据、CSV 导出、强制刷新、价格表状态与同步。
 *
 * 与桌宠插件的路由同构：宿主 `webServer.register({ kind: 'prefix' })` 挂一个前缀，
 * 内部按路径分派；写操作做同源校验，读操作只返回 JSON。
 *
 * @module dsh-szg-token-report/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { DEFAULT_PRICING } from './pricing-data.ts'
import type { AccountCardDraft, AccountLayoutOp, ReportData, UsageBucket, ReportRange } from './protocol.ts'
import { ACCOUNTS_LAYOUT_ROUTE, ACCOUNTS_REFRESH_ROUTE, ACCOUNTS_ROUTE, PRICING_ROUTE, REFRESH_ROUTE, REPORT_ROUTE, normalizeRange } from './protocol.ts'
import type { ReportService } from './report.ts'
import type { AccountService } from './accounts/service.ts'
import { LayoutError } from './accounts/layout.ts'
import { syncPricing } from './pricing-sync.ts'

/** 路由处理所需的依赖。 */
export interface RouterDeps {
  /** 报表服务。 */
  service: ReportService
  /** 账户服务（额度/余额查询）。 */
  accounts: AccountService
  /** dsh home（价格同步写覆盖文件用）。 */
  dshHome: string
  /** 同步价格的抓取实现（可注入，测试用）。 */
  fetchModels?: (url: string) => Promise<unknown>
  /** 汇率（USD → CNY），用于把 OpenRouter 美元价折算成人民币。 */
  usdToCny: number
}

/** 写 JSON 响应。 */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * 同源校验：浏览器跨站发起的写请求会带外站 Origin，直接拒掉。
 * @param req - 请求对象。
 * @returns 是否同源。
 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * 读请求体并解析 JSON。
 * @param req - 请求对象。
 * @param maxBytes - 上限；超限按解析失败处理。
 * @returns 解析结果；失败返回 null。
 */
function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        resolveBody(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolveBody(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolveBody(null)
      }
    })
    req.on('error', () => { resolveBody(null) })
  })
}

/** CSV 单元格转义。 */
function cell(value: string | number | null): string {
  const text = value === null ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** 金额保留 4 位、token 原样、比率 1 位小数。 */
function money(value: number): string {
  return value.toFixed(4)
}

/**
 * 生成 CSV（三段：按天 / 按通道 / 按模型；每段自带表头，便于直接进表格工具透视）。
 * @param data - 报表数据。
 * @returns CSV 文本（带 BOM 由调用方补）。
 */
export function renderCsv(data: ReportData): string {
  const header = ['段', '日期/对象', '通道', '模型', '调用', '输入', '输出', '缓存命中', '缓存未命中', '合计', '命中率%', '实际支出', '标价价值', '缓存节省']
  const rows: string[][] = [header]
  const push = (segment: string, bucket: UsageBucket, label: string, provider = '', model = ''): void => {
    rows.push([
      segment, label, provider, model,
      String(bucket.calls), String(bucket.input), String(bucket.output),
      String(bucket.cacheHit), String(bucket.cacheMiss), String(bucket.total),
      bucket.hitRate === null ? '' : bucket.hitRate.toFixed(1),
      money(bucket.cost), money(bucket.listCost), money(bucket.saved),
    ])
  }
  push('累计', data.totals, '全部时间')
  push('今日', data.today, '今天')
  push('昨日', data.yesterday, '昨天')
  push('本月', data.month, '本月')
  push(`窗口(${data.range})`, data.window, data.range)
  for (const day of data.days) push('按天', day, day.date)
  for (const provider of data.providers) push('按通道', provider, provider.providerLabel, provider.provider, '')
  for (const model of data.models) push('按模型', model, `${model.providerLabel} / ${model.model}`, model.provider, model.model)
  for (const source of data.sources) {
    rows.push([
      '按来源', source.label, '', '', String(source.calls), '', '', '', '', String(source.units),
      '', money(source.cost), money(source.listCost), '',
    ])
  }
  for (const session of data.sessions) push('按会话', session, session.sessionId, session.providers.join(' '), '')
  return rows.map(row => row.map(value => cell(value)).join(',')).join('\n')
}

/**
 * 把请求体收窄成布局操作。
 *
 * 只做**形状**校验（字段在不在、类型对不对），语义校验留给服务层：
 * 「id 存不存在」「排列是不是同一批卡片」这类判断需要当前目录，
 * 放在这里会变成两处各自维护的规则。
 * @param raw - 请求体。
 * @returns 操作；形状非法时为 null。
 */
export function parseLayoutOp(raw: unknown): AccountLayoutOp | null {
  const record = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const op = record['op']
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  switch (op) {
    case 'hide':
    case 'restore':
    case 'remove': {
      const id = text(record['id'])
      return id.length > 0 ? { op, id } : null
    }
    case 'reorder': {
      const group = record['group'] === 'api' ? 'api' : record['group'] === 'subscription' ? 'subscription' : null
      const ids = Array.isArray(record['ids'])
        ? record['ids'].map(item => text(item)).filter(item => item.length > 0)
        : null
      if (group === null || ids === null || ids.length === 0) return null
      return { op: 'reorder', group, ids }
    }
    case 'add': {
      const card = record['card']
      if (typeof card !== 'object' || card === null) return null
      const source = card as Record<string, unknown>
      const list = (value: unknown): string[] | undefined => Array.isArray(value)
        ? value.map(item => text(item)).filter(item => item.length > 0)
        : undefined
      const optional = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
      const draft: AccountCardDraft = {}
      const id = text(source['id'])
      if (id.length > 0) draft.id = id
      if (typeof source['name'] === 'string') draft.name = source['name']
      const mode = source['mode']
      if (mode === 'api' || mode === 'subscription' || mode === 'mixed') draft.mode = mode
      const adapter = text(source['adapter'])
      if (adapter.length > 0) draft.adapter = adapter
      const channels = list(source['channels'])
      if (channels !== undefined) draft.channels = channels
      const credentialRefs = list(source['credentialRefs'])
      if (credentialRefs !== undefined) draft.credentialRefs = credentialRefs
      const secretRefs = list(source['secretRefs'])
      if (secretRefs !== undefined) draft.secretRefs = secretRefs
      const consoleUrl = optional(source['consoleUrl'])
      if (consoleUrl !== undefined) draft.consoleUrl = consoleUrl
      const note = optional(source['note'])
      if (note !== undefined) draft.note = note
      const reason = optional(source['unsupportedReason'])
      if (reason !== undefined) draft.unsupportedReason = reason
      return { op: 'add', card: draft }
    }
    case 'update': {
      const id = text(record['id'])
      const patchRaw = record['patch']
      if (id.length === 0 || typeof patchRaw !== 'object' || patchRaw === null) return null
      const patchSource = patchRaw as Record<string, unknown>
      const patch: { name?: string; mode?: 'subscription' | 'api' | 'mixed' } = {}
      if (typeof patchSource['name'] === 'string') patch.name = patchSource['name']
      const mode = patchSource['mode']
      if (mode === 'api' || mode === 'subscription' || mode === 'mixed') patch.mode = mode
      if (patch.name === undefined && patch.mode === undefined) return null
      return { op: 'update', id, patch }
    }
    case 'reset':
      return { op: 'reset' }
    default:
      return null
  }
}

/**
 * 处理 `/szg-token-report` 下的全部请求。
 * @param deps - 路由依赖。
 * @param req - 请求对象。
 * @param res - 响应对象。
 */
export async function handleReportRequest(
  deps: RouterDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname

  if (path === REPORT_ROUTE || path === `${REPORT_ROUTE}.csv`) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    try {
      const range: ReportRange = normalizeRange(url.searchParams.get('range'))
      const data = await deps.service.report({ range, refresh: url.searchParams.get('refresh') === '1' })
      if (path.endsWith('.csv')) {
        const body = `\ufeff${renderCsv(data)}`
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="token_report_${new Date().toISOString().slice(0, 10)}.csv"`,
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        })
        res.end(body)
        return
      }
      writeJson(res, 200, { ok: true, data })
    } catch (error) {
      writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (path === REFRESH_ROUTE) {
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, error: 'cross-origin-rejected' })
      return
    }
    try {
      const body = await readJsonBody(req, 4096)
      const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
      const data = await deps.service.report({
        range: normalizeRange(typeof record['range'] === 'string' ? record['range'] : null),
        refresh: true,
      })
      writeJson(res, 200, { ok: true, data })
    } catch (error) {
      writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (path === ACCOUNTS_ROUTE) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    try {
      writeJson(res, 200, { ok: true, data: await deps.accounts.snapshot() })
    } catch (error) {
      writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (path === ACCOUNTS_REFRESH_ROUTE) {
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, error: 'cross-origin-rejected' })
      return
    }
    try {
      const body = await readJsonBody(req, 4096)
      const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
      const ids = Array.isArray(record['ids'])
        ? record['ids'].filter((id): id is string => typeof id === 'string' && id.length > 0)
        : undefined
      const outcome = await deps.accounts.refresh({
        ...ids === undefined ? {} : { ids },
        force: record['force'] === true,
      })
      writeJson(res, 200, { ok: true, data: outcome })
    } catch (error) {
      writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (path === ACCOUNTS_LAYOUT_ROUTE) {
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, error: 'cross-origin-rejected' })
      return
    }
    try {
      const body = await readJsonBody(req, 8192)
      const op = parseLayoutOp(body)
      if (op === null) {
        writeJson(res, 400, { ok: false, error: '不是合法的卡片布局操作（op 或字段不完整）' })
        return
      }
      writeJson(res, 200, { ok: true, data: await deps.accounts.mutate(op) })
    } catch (error) {
      // 输入不合法（400）与写盘失败（500）必须分开：前者用户改一下就能过，
      // 后者是环境问题，界面上的建议完全不同。
      if (error instanceof LayoutError) writeJson(res, 400, { ok: false, error: error.message })
      else writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (path === PRICING_ROUTE) {
    if (req.method === 'GET') {
      const overrides = deps.service.priceBook.overrides()
      writeJson(res, 200, {
        ok: true,
        data: {
          path: overrides.path,
          updatedAt: overrides.updatedAt,
          entries: overrides.entries,
          builtinEntries: Object.keys(DEFAULT_PRICING).length,
        },
      })
      return
    }
    writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }

  if (path === `${PRICING_ROUTE}/sync`) {
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, error: 'cross-origin-rejected' })
      return
    }
    try {
      const result = await syncPricing({
        service: deps.service,
        dshHome: deps.dshHome,
        usdToCny: deps.usdToCny,
        ...(deps.fetchModels === undefined ? {} : { fetchModels: deps.fetchModels }),
      })
      writeJson(res, 200, { ok: true, data: result })
    } catch (error) {
      writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  writeJson(res, 404, { ok: false, error: 'not-found' })
}
