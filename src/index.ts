/**
 * 时之光 Token 用量报表 · 宿主半边（`dsh-szg-token-report`）。
 *
 * 迁移自 szg 项目的 token 报表（`szg/core/token_stats.py` + `/api/token_report` +
 * `gui/static/report.js` + `core/price_sync.py`），落点为 dsh 原生插件：
 *
 * - **数据源换了归属**：szg 侧靠「每次 LLM 调用自己落库」，dsh 侧不必再抄一份——
 *   会话日志里 `assistant/message` 的 `usage` 就是权威计量，且额外带 `provider`，
 *   于是「同一模型名在不同通道价格不同」这个 szg 侧长期回避的难题，在 dsh 侧可以直接解决。
 * - **路由**：`/szg-token-report/report`（JSON）、`/report.csv`（导出）、`/refresh`（强制重建）、
 *   `/pricing`（价格表状态）、`/pricing/sync`（一键补价）、`/accounts`（额度/余额快照）、
 *   `/accounts/refresh`（刷新账户）、`/accounts/layout`（卡片布局：删除/排序/添加，只写本地布局文件）。
 * - **工具**：`token_report` 让 agent 在对话里直接回答用量与花费。
 * - **浏览器半边**：把报表页注册进 `settings.section`（见 `./client/index.ts`）。
 *
 * 数据与价格都落在 `$DSH_HOME/szg-token-report/`：`usage-cache.json`（派生加速件，
 * 可删）、`pricing.overrides.json`（人工/自动补价，热加载）、`openrouter-models.json`（抓价缓存）、
 * `accounts.json`（账户定义，别的插件也会写）、`account-cards.json`（**卡片布局**，只归本插件写）。
 *
 * @module dsh-szg-token-report
 */

import { homedir } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS } from './accounts/adapters/index.ts'
import { readProviderDirectory, type LlmLike, type SettingsLike } from './accounts/candidates.ts'
import { AccountsCatalog } from './accounts/config.ts'
import { AccountLayoutStore } from './accounts/layout.ts'
import { AccountService } from './accounts/service.ts'
import type { CredentialsLike } from './accounts/credentials.ts'
import { UsageIndexer } from './index-store.ts'
import { PriceBook } from './pricing.ts'
import { REPORT_ROUTE_PREFIX } from './protocol.ts'
import { ReportService } from './report.ts'
import { handleReportRequest } from './routes.ts'
import { registerTokenReportTool } from './tools.ts'
import { errorText, stringOf } from './text.ts'

/** Cordis 插件名。 */
export const name = 'szg-token-report'

/**
 * 硬依赖：`tools` 用于注册报表工具，`webServer` 用于挂报表路由。
 *
 * 与桌宠插件同样的教训：`webServer` 必须在宿主服务挂载后才 apply，用软获取
 * 会拿到 undefined 并静默跳过路由注册（症状 = 界面有页面但接口 404）。
 */
export const inject = ['tools', 'webServer']

/** 插件配置。 */
export interface Config {
  /** 关掉即不注册路由、工具与事件订阅。 */
  enabled: boolean
  /** dsh home；留空取 `DSH_HOME`，再退回 `~/.dsh`。 */
  dshHome: string
  /** 索引新鲜度（毫秒）：该窗口内直接复用上次扫描结果。 */
  ttlMs: number
  /** 日趋势保留天数。 */
  days: number
  /** 周趋势保留周数。 */
  weeks: number
  /** 会话榜条数。 */
  sessionTop: number
  /** 工具桥用量库路径（szg python 侧 token_stats.db）；空串 = 不读旁路来源。 */
  toolUsageDb: string
  /** 美元 → 人民币汇率（价格同步折算用）。 */
  usdToCny: number
  /** 启动后预热索引的延迟（毫秒）；0 = 不预热。 */
  warmupMs: number
}

/** 插件配置 schema（loader 会补默认值）。 */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  dshHome: z.string().default(''),
  ttlMs: z.number().default(20000),
  days: z.number().default(30),
  weeks: z.number().default(12),
  sessionTop: z.number().default(20),
  toolUsageDb: z.string().default(''),
  usdToCny: z.number().default(7.2),
  warmupMs: z.number().default(8000),
})

/** 路由注册所需的最小 webServer 形状（结构型约束，避免跨包类型依赖）。 */
interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/**
 * 解析 dsh home。
 * @param configured - 配置里的显式值。
 * @returns 绝对路径。
 */
function resolveDshHome(configured: string): string {
  const explicit = configured.trim()
  if (explicit.length > 0) return resolve(explicit.replace(/^~(?=$|[\\/])/, homedir()))
  const env = process.env['DSH_HOME']?.trim()
  if (env !== undefined && env.length > 0) return resolve(env.replace(/^~(?=$|[\\/])/, homedir()))
  return resolve(homedir(), '.dsh')
}

/**
 * 读数并夹取到区间；非有限数返回兜底值。
 * @param value - 原始值。
 * @param min - 下界。
 * @param max - 上界。
 * @param fallback - 兜底值。
 * @returns 夹取后的数。
 */
function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

/**
 * 注册报表的宿主能力：路由、工具、会话事件订阅与索引预热。
 * @param ctx - 插件上下文（已注入 `tools` 与 `webServer`）。
 * @param config - 插件配置（schemastery 已补默认值）。
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config
  if (!resolved.enabled) return

  const dshHome = resolveDshHome(resolved.dshHome)
  const indexer = new UsageIndexer({
    dshHome,
    ttlMs: clamp(resolved.ttlMs, 0, 3_600_000, 20_000),
    toolUsageDb: resolved.toolUsageDb.trim(),
  })
  const book = new PriceBook(dshHome)
  const service = new ReportService(indexer, book, {
    days: clamp(resolved.days, 1, 365, 30),
    weeks: clamp(resolved.weeks, 1, 104, 12),
    sessionTop: clamp(resolved.sessionTop, 1, 200, 20),
  })
  // 账户额度/余额：独立于本机报表的数据面。目录按 accounts.json 热加载；
  // 凭据走宿主凭据服务（缺席时退回进程环境变量），缓存只在内存里，重启即弃。
  // ★凭据服务用 getter 惰性取：本插件可能先于它挂载（加载时 ctx.get 会是 undefined），
  //   且凭据缝要求逐次操作解析，轮换后的 Key 下一次查询即生效。
  // 布局（顺序 / 隐藏 / 自定义卡片）落在 account-cards.json：**只写这一份**，
  // accounts.json 归别的插件与手工配置写，两边不抢文件。
  const layout = new AccountLayoutStore(dshHome)
  const accounts = new AccountService({
    catalog: new AccountsCatalog(dshHome, ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS, layout),
    credentials: () => ctx.get('credentials') as CredentialsLike | undefined,
    layout,
    // 供应商目录同样逐次解析：路由会被随时增删（多账号订阅就是加一条路由），
    // 缓存一份会让「刚加完的账号在候选里找不到」变成必然。
    directory: () => readProviderDirectory({
      settings: () => ctx.get('settings') as SettingsLike | undefined,
      llm: () => ctx.get('llm') as LlmLike | undefined,
    }),
  })

  // 实时用量：刚聊完的一轮不必等日志落盘就能出现在报表里（与扫描行按 sessionId+seq 幂等合并）。
  ctx.on('session/event', ((session: unknown, event: unknown) => {
    try {
      const host = typeof session === 'object' && session !== null ? session as Record<string, unknown> : {}
      const id = stringOf(host['id'])
      if (id.length === 0) return
      indexer.observe(id, event)
    } catch {
      // 观察者绝不能影响会话主流程。
    }
  }))

  const warmupMs = clamp(resolved.warmupMs, 0, 600_000, 8_000)
  if (warmupMs > 0) {
    const timer = setTimeout(() => {
      void indexer.snapshot({}).catch((error: unknown) => {
        process.stderr.write(`[szg-token-report] 索引预热失败：${errorText(error)}\n`)
      })
    }, warmupMs)
    timer.unref()
    ctx.effect(() => () => { clearTimeout(timer) }, 'szg-token-report:warmup')
  }

  const webServer = ctx.get('webServer') as unknown as WebServerLike | undefined
  if (webServer === undefined) {
    process.stderr.write('[szg-token-report] webServer 服务缺席，报表路由未注册\n')
  } else {
    try {
      ctx.effect(() => {
        const dispose = webServer.register({
          kind: 'prefix',
          path: REPORT_ROUTE_PREFIX,
          handler: (req, res) => handleReportRequest({
            service,
            accounts,
            dshHome,
            usdToCny: clamp(resolved.usdToCny, 1, 20, 7.2),
          }, req, res),
        })
        return () => { dispose() }
      }, 'szg-token-report:routes')
    } catch (error) {
      process.stderr.write(`[szg-token-report] 路由注册失败：${errorText(error)}\n`)
    }
  }

  try {
    registerTokenReportTool(ctx, service, accounts)
  } catch (error) {
    process.stderr.write(`[szg-token-report] 工具注册失败：${String(error)}\n`)
  }
}
