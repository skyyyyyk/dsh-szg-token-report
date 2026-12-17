/**
 * 账户链路（浏览器半边）：与本机报表**完全独立**的一条数据链。
 *
 * 独立体现在三处，都是产品语义而非实现细节：
 *  - 切「今日 / 近 7 天」只重拉本机报表，账户数字不跟着重查供应商；
 *  - 「重建索引」不触发任何账户查询；
 *  - 面板关掉（没有订阅者）就一条请求也没有，宿主同样不会自行轮询。
 *
 * 自动刷新走 `force: false`，由宿主的每账户最小间隔决定是否真的打到供应商；
 * 用户点「刷新账户」走 `force: true`，是明确的即时意图。
 *
 * 2026-12-10 修正（用户报「第一次点开用量报表，账户区一片空白，要手点刷新账户才出数」），
 * 三条都是**可复现的机制缺陷**，不是偶发：
 *  1. **面板出现就必须对一次**。旧实现只在 `status === 'idle'` 时拉，而首刷一失败状态就成了
 *     `error`——之后每次打开面板都一次请求都不发，界面停在空白（`data === null` 时卡片区
 *     什么都不渲染）。现在的判据是「有没有人订阅」：订阅数 0 → 1 一定拉一次。
 *  2. **失败要自己重试**。旧实现把恢复寄托在 60 秒定时器上，而桌面窗口被系统降频/冻结时
 *     定时器可能整段不触发，用户看到的就是「一直不刷新」。现在失败后按 1.5s/4s/9s/20s 四档
 *     自动重试（有订阅者且页面可见时），用尽才交给常规定时器。
 *  3. **没人在看就不打供应商**。旧实现从页面加载起就每分钟轮询一遍全部供应商，面板没开也一样；
 *     现在定时器随订阅者生灭，打开面板那一刻再补一次（数据不够新时越过宿主节流，但留 30 秒地板）。
 *
 * 另外两条并发纪律：
 *  - 同强度的重复调用**并进**正在飞的那一次，不 abort 重来（省一次上游查询）；
 *  - 用户点刷新（force）**不会**被定时器/后台那一次打断，反过来则允许（后台让路）。
 *
 * @module dsh-szg-token-report/client/accounts-link
 */

import { ACCOUNTS_LAYOUT_ROUTE, ACCOUNTS_REFRESH_ROUTE, ACCOUNTS_ROUTE, type AccountLayoutOp, type AccountsData, type AccountsLayoutResult, type AccountsRefreshResult } from '../protocol.ts'
import { errorText, stringOf } from '../text.ts'

/** 一次刷新的结果（给界面说清「这次到底查了没有」）。 */
export interface AccountsRunOutcome {
  /** 这次刷新完成的时刻（毫秒）。 */
  at: number
  /** 真正发起了上游查询（或并进了正在飞的查询）的账户 id。 */
  refreshed: string[]
  /** 被宿主跳过的账户 id（最小刷新间隔内，或没有查询适配器）。 */
  skipped: string[]
  /** 这一次是否是用户显式刷新（`force`）。 */
  force: boolean
}

/** 账户链路状态。 */
export interface AccountsLinkState {
  /** 生命周期阶段。 */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** 最近一次快照（含未刷新时的缓存值）。 */
  data: AccountsData | null
  /** 链路级失败原因（单个账户的失败由卡片自己表达）。 */
  error: string | null
  /** 是否有一次刷新在途。 */
  refreshing: boolean
  /** 是否有一次布局操作在途（管理面板据此禁用按钮，避免连点造成顺序错乱）。 */
  layoutBusy: boolean
  /** 最近一次布局操作的结果（成功说明或失败原因），可直接展示。 */
  notice: string | null
  /** 最近一次**成功**取数的时刻；从未成功时为 null。 */
  lastSuccessAt: number | null
  /** 连续失败次数（成功后归零）。界面据此显示「第几次重试」。 */
  attempt: number
  /** 下一次自动重试的时刻；没有排程时为 null（界面可据此显示倒计时）。 */
  retryAt: number | null
  /** 最近一次刷新的账（真查了哪些、跳过了哪些）；从未刷新过时为 null。 */
  lastRun: AccountsRunOutcome | null
}

/** 账户链路的对外能力面。 */
export interface AccountsLink {
  /** 交给 React 的裸 observable。 */
  readonly state: {
    getSnapshot(): AccountsLinkState
    subscribe(listener: () => void): () => void
  }
  /**
   * 刷新账户。
   * @param force - true = 越过宿主的最小刷新间隔（用户显式点击）。
   */
  refresh(force?: boolean): void
  /**
   * 改卡片布局（隐藏 / 恢复 / 排序 / 新增 / 改名改类型 / 彻底删除 / 恢复默认）。
   *
   * 服务端回的就是**操作后的最新快照**，因此这里不做乐观更新：一次往返几十毫秒，
   * 而乐观更新要额外维护「回滚时按什么顺序摆回去」的账，得不偿失。
   * @param op - 操作。
   */
  layout(op: AccountLayoutOp): void
  /** 释放计时器与监听。 */
  dispose(): void
}

/** 面板开着时的自动刷新间隔（毫秒）：与宿主默认最小刷新间隔一致，避免空转。 */
const AUTO_REFRESH_MS = 60_000

/** 面板重新打开时，数据比这个更旧就认为「用户想看的不是这份数」。 */
const MOUNT_STALE_MS = 20_000

/** 两次「打开即强制刷新」之间的地板（毫秒）：来回切页面不会把供应商刷爆。 */
const MOUNT_FORCE_GAP_MS = 30_000

/** 失败后的自动重试梯度（毫秒）；用尽后交给常规定时器。 */
const RETRY_DELAYS_MS: readonly number[] = [1_500, 4_000, 9_000, 20_000]

/** 收窄成普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/**
 * 创建账户链路。
 * @returns 链路能力面。
 */
export function createAccountsLink(): AccountsLink {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined'
  const listeners = new Set<() => void>()
  let state: AccountsLinkState = {
    status: 'idle',
    data: null,
    error: null,
    refreshing: false,
    layoutBusy: false,
    notice: null,
    lastSuccessAt: null,
    attempt: 0,
    retryAt: null,
    lastRun: null,
  }
  let timer: number | null = null
  let retryTimer: number | null = null
  let disposed = false
  let inflight: AbortController | null = null
  /** 在飞的那一次是不是用户显式刷新（决定谁能打断谁）。 */
  let inflightForce = false
  /** 上一次「打开即强制刷新」的时刻（毫秒）：用于 30 秒地板。 */
  let lastForcedAt = 0

  const publish = (patch: Partial<AccountsLinkState>): void => {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }

  const readSnapshot = async (signal: AbortSignal): Promise<void> => {
    const response = await fetch(ACCOUNTS_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store', signal })
    const body: unknown = await response.json()
    const record = asRecord(body)
    if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
    publish({ status: 'ready', data: record['data'] as AccountsData, error: null })
  }

  /** 清掉待触发的重试计时器（不动 `retryAt`，由各调用点自己决定怎么写）。 */
  const clearRetry = (): void => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  /**
   * 排一次失败重试。
   *
   * 只在「还有人在看」时排：面板关掉之后不该继续打供应商——用户再打开时会立刻补一次。
   */
  const scheduleRetry = (): void => {
    if (!hasWindow || disposed) return
    if (listeners.size === 0) return
    const delay = RETRY_DELAYS_MS[state.attempt - 1]
    if (delay === undefined) return
    clearRetry()
    retryTimer = window.setTimeout(() => {
      retryTimer = null
      if (disposed || listeners.size === 0) return
      // 页面在后台时先不查（供应商请求没必要在看不见的时候发），等回到前台由 visibility 补。
      if (document.hidden) {
        publish({ retryAt: null })
        return
      }
      void run(false)
    }, delay)
    publish({ retryAt: Date.now() + delay })
  }

  const run = async (force: boolean): Promise<void> => {
    if (disposed) return
    if (inflight !== null) {
      // 已经在跑：更弱或同强度的调用并进这一次（await 同一个结果，不必再打一遍上游）；
      // 只有「用户点刷新」可以打断正在跑的自动刷新。
      if (!force || inflightForce) return
      inflight.abort()
    }
    const controller = new AbortController()
    inflight = controller
    inflightForce = force
    if (force) lastForcedAt = Date.now()
    clearRetry()
    publish({ refreshing: true, error: null, retryAt: null })
    try {
      // 先读缓存快照：页面秒出上次的数字，再打供应商刷新。
      await readSnapshot(controller.signal)
      const response = await fetch(ACCOUNTS_REFRESH_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(force ? { force: true } : {}),
        signal: controller.signal,
      })
      const body: unknown = await response.json()
      const record = asRecord(body)
      if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
      const outcome = record['data'] as AccountsRefreshResult
      const at = Date.now()
      publish({
        status: 'ready',
        data: outcome.data,
        error: null,
        lastSuccessAt: at,
        attempt: 0,
        retryAt: null,
        lastRun: {
          at,
          refreshed: outcome.refreshed ?? [],
          skipped: outcome.skipped ?? [],
          force,
        },
      })
    } catch (error) {
      if (controller.signal.aborted) return
      publish({
        status: state.data === null ? 'error' : 'ready',
        error: errorText(error),
        attempt: state.attempt + 1,
      })
      scheduleRetry()
    } finally {
      if (inflight === controller) {
        inflight = null
        inflightForce = false
        publish({ refreshing: false })
      }
    }
  }

  /**
   * 改布局：一次 POST 拿到新快照并换上。
   *
   * 失败时**重拉一次快照**：失败的原因常常是「提交的卡片集已经变了」（另一个标签页刚改过），
   * 此时正确动作是让界面跟上磁盘，而不是停在用户看到的那份旧数据上。
   * @param op - 布局操作。
   */
  const runLayout = async (op: AccountLayoutOp): Promise<void> => {
    if (disposed) return
    publish({ layoutBusy: true, notice: null })
    try {
      const response = await fetch(ACCOUNTS_LAYOUT_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(op),
      })
      const body: unknown = await response.json()
      const record = asRecord(body)
      if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
      const result = record['data'] as AccountsLayoutResult
      publish({ status: 'ready', data: result.data, error: null, layoutBusy: false, notice: result.notice })
    } catch (error) {
      publish({ layoutBusy: false, notice: `操作未生效：${errorText(error)}` })
      try {
        const controller = new AbortController()
        await readSnapshot(controller.signal)
      } catch {
        // 重拉也失败时保持现状：至少把失败原因留在了 notice 里。
      }
    }
  }

  /** 开定时器：只在一个订阅者都没有时停掉，绝不在无人查看时空转。 */
  const startTimer = (): void => {
    if (!hasWindow || timer !== null) return
    timer = window.setInterval(() => {
      if (disposed || listeners.size === 0 || document.hidden) return
      void run(false)
    }, AUTO_REFRESH_MS)
  }

  /** 停定时器。 */
  const stopTimer = (): void => {
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
  }

  const visibility = (): void => {
    if (!hasWindow || disposed) return
    if (document.hidden || listeners.size === 0) return
    void run(false)
  }
  if (hasWindow) document.addEventListener('visibilitychange', visibility)

  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        if (listeners.size === 1) {
          // ★ 面板刚出现就是「用户此刻想看数」：一定对一次。
          //   数据够新（20 秒内成功过）时交给宿主节流即可；否则越过节流，但留 30 秒地板。
          const now = Date.now()
          const fresh = state.lastSuccessAt !== null && now - state.lastSuccessAt < MOUNT_STALE_MS
          const force = !fresh && state.data !== null && now - lastForcedAt >= MOUNT_FORCE_GAP_MS
          void run(force)
          startTimer()
        }
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) {
            stopTimer()
            clearRetry()
            publish({ retryAt: null })
          }
        }
      },
    },
    refresh: (force = false): void => { void run(force) },
    layout: (op: AccountLayoutOp): void => {
      // 布局操作与刷新严格分开：改布局**不打供应商接口**（本地写盘 + 回快照），
      // 因此连点排序不会顺带把上游额度查一遍。
      void runLayout(op)
    },
    dispose: (): void => {
      disposed = true
      inflight?.abort()
      stopTimer()
      clearRetry()
      if (hasWindow) document.removeEventListener('visibilitychange', visibility)
      listeners.clear()
    },
  }
}
