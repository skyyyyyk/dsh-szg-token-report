/**
 * 报表 · 宿主链路（浏览器半边）。
 *
 * 一条链路把报表数据送进 React，组件只负责渲染：
 *  - 打开页面时拉一次 `/szg-token-report/report`；窗口切换、手动刷新都重拉。
 *  - 页面可见时每 60 秒静默重拉一次（报表是「看一眼」的页面，不值得为它开推送通道，
 *    但也不该让用户看到十分钟前的数字）。
 *  - 页面不可见时停下一切请求（不占连接配额、不在后台空转）。
 *
 * 与桌宠链路的差别：报表没有「状态一变就推」的语义（数据由用户主动查看），
 * 因此这里刻意不做 SSE，只用一次 fetch + 定时器，代码量与故障面都小一个量级。
 *
 * @module dsh-szg-token-report/client/link
 */

import {
  PRICING_SYNC_ROUTE,
  REPORT_ROUTE,
  normalizeRange,
  type PricingSyncResult,
  type ReportData,
  type ReportRange,
} from '../protocol.ts'
import { errorText, stringOf } from '../text.ts'

/** 链路状态（React 读取的不可变值：只有引用变化才算变化）。 */
export interface ReportLinkState {
  /** 生命周期阶段。 */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** 最近一次成功的报表数据。 */
  data: ReportData | null
  /** 失败原因（人类可读）。 */
  error: string | null
  /** 当前窗口。 */
  range: ReportRange
  /** 是否正在强制重建索引。 */
  refreshing: boolean
  /** 是否正在同步价格。 */
  syncing: boolean
  /** 价格同步结果提示。 */
  notice: string | null
}

/** 报表链路的对外能力面（由 `apply` 交给组件）。 */
export interface ReportLink {
  /** 交给 React 的裸 observable（经 inject 的 hooks 隔间绑成 `useReportState`）。 */
  readonly state: {
    getSnapshot(): ReportLinkState
    subscribe(listener: () => void): () => void
  }
  /** 切换窗口（立即重拉）。 */
  selectRange(range: ReportRange): void
  /** 强制重建索引并重拉。 */
  refresh(): void
  /** 一键同步价格。 */
  syncPricing(): void
  /** 释放计时器。 */
  dispose(): void
}

/** 前端静默刷新间隔（页面可见时）。 */
const AUTO_REFRESH_MS = 60_000

/** 收窄成普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/**
 * 创建一条报表链路。生命周期归调用方（客户端插件的 `apply`）。
 * @returns 链路能力面。
 */
export function createReportLink(): ReportLink {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined'
  const listeners = new Set<() => void>()
  let state: ReportLinkState = {
    status: 'idle',
    data: null,
    error: null,
    range: 'today',
    refreshing: false,
    syncing: false,
    notice: null,
  }
  let timer: number | null = null
  let disposed = false
  let inflight: AbortController | null = null

  const publish = (patch: Partial<ReportLinkState>): void => {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }

  const load = async (options: { force?: boolean } = {}): Promise<void> => {
    if (disposed) return
    inflight?.abort()
    const controller = new AbortController()
    inflight = controller
    publish({ status: state.data === null ? 'loading' : state.status, error: null })
    try {
      const url = `${REPORT_ROUTE}?range=${state.range}${options.force === true ? '&refresh=1' : ''}`
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      })
      const body: unknown = await response.json()
      const record = asRecord(body)
      if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
      publish({ status: 'ready', data: record['data'] as ReportData, error: null })
    } catch (error) {
      if (controller.signal.aborted) return
      publish({
        status: state.data === null ? 'error' : 'ready',
        error: errorText(error),
      })
    } finally {
      if (inflight === controller) inflight = null
      publish({ refreshing: false })
    }
  }

  const schedule = (): void => {
    if (!hasWindow) return
    if (timer !== null) window.clearInterval(timer)
    timer = window.setInterval(() => {
      if (!disposed && !document.hidden) void load()
    }, AUTO_REFRESH_MS)
  }

  const visibility = (): void => {
    if (!hasWindow || disposed) return
    if (!document.hidden) void load()
  }
  if (hasWindow) document.addEventListener('visibilitychange', visibility)
  schedule()

  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        if (state.status === 'idle') void load()
        return () => { listeners.delete(listener) }
      },
    },
    selectRange: (range: ReportRange): void => {
      const next = normalizeRange(range)
      if (next === state.range) return
      publish({ range: next })
      void load()
    },
    refresh: (): void => {
      publish({ refreshing: true })
      void load({ force: true })
    },
    syncPricing: (): void => {
      if (state.syncing) return
      publish({ syncing: true, notice: null })
      void (async () => {
        try {
          const response = await fetch(PRICING_SYNC_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
          const body: unknown = await response.json()
          const record = asRecord(body)
          if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
          const result = record['data'] as PricingSyncResult
          publish({
            syncing: false,
            notice: result.applied
              ? `价格同步完成：更新 ${result.changed} 项`
              : (result.messages[0] ?? '无需更新'),
          })
          await load()
        } catch (error) {
          publish({ syncing: false, notice: `价格同步失败：${errorText(error)}` })
        }
      })()
    },
    dispose: (): void => {
      disposed = true
      inflight?.abort()
      if (timer !== null) window.clearInterval(timer)
      timer = null
      if (hasWindow) document.removeEventListener('visibilitychange', visibility)
      listeners.clear()
    },
  }
}
