/**
 * 时之光 Token 用量报表 · 浏览器半边入口。
 *
 * 只做两件事：建两条宿主链路（`./link.ts` / `./accounts-link.ts`），把
 * {@link TokenReport} 注册成**主界面左侧栏「用量报表」主页面**（`sidebar.panellist` + `main`）。
 *
 * 为什么是 `sidebar.panellist` + `main`（2026-10-14 用户口径：把设置里的用量报表
 * 按钮及页面，移动到主界面的模型管理下方）：报表是**每天都会扫一眼**的完整页面
 * （KPI + 账户卡片 + 表格 + 图表 + 导出），挂在设置里要先开设置面板、再切分节，
 * 两步才看得到；主界面侧栏一格直达。顺序取 **29 = 紧随「模型管理」(28) 之后**，
 * 所以它就在模型管理的正下方（官方插件行是 0 / 10，时之光面板占 25~28）。
 *
 * 槽位契约（与「模型管理」同款，写错任一条都是静默故障）：
 *  - **`sidebar.panellist` 的条目 `id` 就是主区 `main` 槽的 key**，两处必须逐字一致；
 *  - **注册进别人的槽必须用 `slots.inject(name, cb)`**：apply 顺序无约束，槽声明晚于本插件也成立；
 *    裸 `register` 到未声明的槽会抛错；
 *  - **主区不提供内边距与滚动**，页面自己拥有（见 `report.css` 的 `.szgtr-root`）。
 *
 * 链路建在 `apply` 而不是组件里：页面里只该有一条 fetch 链与一个计时器。链路由插件
 * fiber 拥有（`ctx.effect` 释放），组件重挂载不会重连；组件要的数据经 inject 的
 * `hooks` 隔间进来（渲染器按来源身份缓存绑定，组件只看到 `useReportState`）。
 *
 * @module dsh-szg-token-report/client
 */

import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 类型副作用：拉入 ui-sidebar 的 SlotMap 合并（`sidebar.panellist` 槽）与 ui-layout 的（`main` 槽）。
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// ui-slots 是槽位/服务本体（没有独立 client 半边），声明直接从包根引入。
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { createAccountsLink } from './accounts-link.ts'
import { createReportLink } from './link.ts'
import { TokenReport, type TokenReportInjected } from './TokenReport.tsx'

/** Cordis 插件名。 */
export const name = 'szg-token-report'

/** 侧栏格子 id 与主区 key（两处必须逐字一致）。 */
const PANEL_ID = 'szg-token-report-panel'

/** 侧栏排序位：紧随「模型管理」(28) 之后 = 模型管理的正下方。 */
const PANEL_ORDER = 29

/**
 * 槽位注册所需的最小形状。
 *
 * `ctx.get('slots')` 的静态类型在客户端半边是宽松的，直接用会触发一批 `no-unsafe-*`；
 * 这里用结构型约束把实际用到的两个方法写清楚——与桌宠插件约束 `webServer` 是同一手法。
 */
interface SlotsLike {
  /** 等目标槽位被声明后再注册（apply 顺序不受约束）。 */
  inject(slot: string, setup: () => void): void
  /** 注册一个槽位条目。 */
  register(options: {
    name: string
    /** `main`（keyed）用 key；`sidebar.panellist`（list）用 id / order / label。 */
    key?: string
    id?: string
    order?: number
    label?: string
    inject?: () => TokenReportInjected
  }, component: unknown): void
}

/**
 * 注册用量报表主页面与侧栏入口。
 * @param ctx - 客户端插件上下文。
 */
export function apply(ctx: Context): void {
  const slots = ctx.get('slots') as SlotsLike | undefined
  if (slots === undefined) return
  const link = createReportLink()
  // 账户链路与本机报表链路各自独立：数据来源、刷新节奏与失败面都不同，
  // 共用一条链会把「供应商接口慢」传染给「看本机用量」这件事。
  const accountsLink = createAccountsLink()
  ctx.effect(() => () => {
    link.dispose()
    accountsLink.dispose()
  }, 'szg-token-report:host link')

  const injected = (): TokenReportInjected => ({
    hooks: { reportState: link.state, accountsState: accountsLink.state },
    reportRange: (range) => { link.selectRange(range) },
    reportRefresh: () => { link.refresh() },
    reportSyncPricing: () => { link.syncPricing() },
    accountsRefresh: (force) => { accountsLink.refresh(force) },
    accountsLayout: (op) => { accountsLink.layout(op) },
  })

  // ── 1. 主区整幅页面 ──
  ctx.effect(() => slots.inject('main', () => slots.register({
    name: 'main',
    key: PANEL_ID,
    inject: injected,
  }, TokenReport)), 'szg-token-report:main page')

  // ── 2. 左侧栏入口（紧邻「模型管理」下方） ──
  ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: PANEL_ORDER,
    label: '用量报表',
  }, SidebarIcon)), 'szg-token-report:sidebar entry')
}

/** 侧栏图标（官方 `sidebar.panellist` 的 icon 位，props 给 `size` / `active`）。 */
function SidebarIcon(props: { size?: number }) {
  return createElement(IconDataOutlineRegular, { size: props.size })
}
