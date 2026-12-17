/**
 * 账户额度/余额契约测试。
 *
 * 三条主线：
 *  1. **适配器解析**：用各家真实响应形状（实测 2026-09-14）做断言，含金额是字符串、多币种、
 *     重置时间、以及 403 的两种语义（无权限 / 没有该订阅）；
 *  2. **配置合并**：出厂声明覆盖所有现有通道，accounts.json 的覆盖要生效、非法项要降级并告警；
 *  3. **服务状态机**：未配置 / 暂不支持 / 已更新 / 上次数据 / 限流 各归其位，最小刷新间隔与并发合并生效，
 *     凭据变更立刻作废旧数据。
 *
 * 全部断言走**真实适配器代码**（只把 fetch 与凭据换成注入实现），避免「测试数据自说自话」。
 *
 * @module dsh-szg-token-report/tests/accounts
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS } from '../src/accounts/adapters/index.ts'
import { parseArkAfpUsage, planTypeOf } from '../src/accounts/adapters/ark-plan.ts'
import {
  billingCycleOf as clineBillingCycle, clineBalance, clineNote, parseClineBalance, parseClinePlan, parseClineUsageLimits, parseClineUser, summarizeClineUsages,
} from '../src/accounts/adapters/cline.ts'
import { parseCodexUsage } from '../src/accounts/adapters/codex.ts'
import { billingCycleOf as commandCodeBillingCycle, commandCodeNote, parseCommandCodeCredits, parseCommandCodeSubscription } from '../src/accounts/adapters/commandcode.ts'
import { parseDeepseekBalance } from '../src/accounts/adapters/deepseek.ts'
import { parseMoonshotBalance } from '../src/accounts/adapters/moonshot.ts'
import { parseOllamaBalance } from '../src/accounts/adapters/ollama.ts'
import { parseOpenRouterCredits, parseOpenRouterKey } from '../src/accounts/adapters/openrouter.ts'
import { parseOpencodeGoUsage } from '../src/accounts/adapters/opencode-go.ts'
import { parseVolcBalance } from '../src/accounts/adapters/volc-billing.ts'
import { parseZhipuBalance } from '../src/accounts/adapters/zhipu.ts'
import { BUILTIN_ACCOUNTS } from '../src/accounts/catalog.ts'
import { AccountsCatalog } from '../src/accounts/config.ts'
import type { CredentialsLike } from '../src/accounts/credentials.ts'
import { AccountService } from '../src/accounts/service.ts'
import { AccountQueryError, type AccountDefinition } from '../src/accounts/types.ts'
import type { AccountCard } from '../src/protocol.ts'

/** 出厂账户 id（测试里用来把无关账户排除掉）。 */
const ALL_IDS = [
  'opencode-go', 'commandcode', 'openai-codex', 'xai-subscription', 'ark-plan', 'ollama-cloud', 'cline', 'opendesign',
  'deepseek-official', 'openrouter', 'moonshotai-cn', 'zhipu', 'ark-api',
]

/** desktop profile 里的全部模型路由 id——出厂声明必须一条不漏地覆盖。 */
const ALL_CHANNELS = [
  'opencode-go', 'opencode-go-union-alpha', 'moonshotai-cn', 'openrouter', 'zhipu',
  'ark', 'ark-auto', 'ark-api', 'commandcode', 'commandcode-claude', 'cliproxy',
  'ollama-cloud', 'openai-codex', 'xai', 'cline', 'opendesign',
]

/**
 * 出厂账户引用的全部凭据名（含配对的第二凭据）。
 *
 * 测试必须把它们从进程环境里摘掉：凭据服务缺席时 `resolveCredential` 会退回 `process.env`，
 * 而开发机/CI 上常常真的配了这些 Key，用例就会从「未配置」变成「已更新」，断言随之失真。
 */
const ALL_CREDENTIAL_REFS: string[] = [...new Set(
  BUILTIN_ACCOUNTS.flatMap(account => [...account.credentialRefs, ...account.secretRefs]),
)]

/** 真实响应样本（与 `scripts/check-adapters.mjs` 共用同一份，避免两处各写一套）。 */
const FIXTURES: Record<string, unknown> = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'real-payloads.json'), 'utf8'),
)

/**
 * 取一份样本。
 * @param name - 样本名。
 * @returns 样本内容。
 */
function fixture<T>(name: string): T {
  const value = FIXTURES[name]
  if (value === undefined) throw new Error(`样本缺失：${name}`)
  return value as T
}

/** 被摘掉的变量原值（用例结束后原样还回去）。 */
const savedEnv = new Map<string, string | undefined>()

beforeEach(() => {
  savedEnv.clear()
  for (const ref of ALL_CREDENTIAL_REFS) {
    savedEnv.set(ref, process.env[ref])
    // 用 Reflect 而非 `delete` 运算符：动态键的 `delete` 会被 lint 判为性能反模式。
    Reflect.deleteProperty(process.env, ref)
  }
})

afterEach(() => {
  for (const [ref, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, ref)
    else process.env[ref] = value
  }
  savedEnv.clear()
})

/** 失败响应替身：状态码 + 可选响应体。 */
interface StubFailure {
  /** HTTP 状态码。 */
  status: number
  /** 响应体（默认空对象）。 */
  body?: unknown
}

/**
 * 判断路由表里的一条是不是「失败响应」。
 * @param value - 路由表的表项。
 * @returns 是否是失败响应描述。
 */
function isStubFailure(value: unknown): value is StubFailure {
  return typeof value === 'object' && value !== null && typeof (value as { status?: unknown }).status === 'number'
}

/**
 * 造一个只回答固定余额/用量的 fetch 替身。
 * @param routes - 路径片段 → 成功响应体或失败描述。
 * @returns 取数替身。
 */
function fetchStub(routes: Record<string, unknown>): typeof fetch {
  return async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const hit = Object.entries(routes).find(([key]) => url.includes(key))
    if (hit === undefined) return new Response('{"error":"not found"}', { status: 404 })
    const raw = hit[1]
    if (isStubFailure(raw)) return new Response(JSON.stringify(raw.body ?? {}), { status: raw.status })
    return new Response(JSON.stringify(raw), { status: 200 })
  }
}

/**
 * 造一个内存凭据实现（含记录读取，覆盖 OAuth 类订阅）。
 * @param values - 引用名 → 值。
 * @param records - 记录地址 → 记录本体。
 * @returns 凭据替身。
 */
function credentialStub(values: Record<string, string>, records: Record<string, unknown> = {}): CredentialsLike {
  return {
    resolve: async (ref: string) => (values[ref] === undefined ? undefined : { value: values[ref], source: 'test' }),
    readRecord: async (key: string) => records[key],
  }
}

/**
 * 建一个临时 home 目录并在其中预置 szg-token-report/accounts.json。
 * @param file - 覆盖文件内容。
 * @returns 目录路径。
 */
function makeHome(file: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'szg-acct-'))
  mkdirSync(join(dir, 'szg-token-report'), { recursive: true })
  writeFileSync(join(dir, 'szg-token-report', 'accounts.json'), JSON.stringify(file), 'utf8')
  return dir
}

/**
 * 建一个只启用单个账户的账户目录。
 * @param id - 要保留的账户 id。
 * @returns 目录实例。
 */
function catalogOnly(id: string): AccountsCatalog {
  return new AccountsCatalog(makeHome({ disabled: ALL_IDS.filter(other => other !== id) }), ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS)
}

describe('适配器解析', () => {
  it('DeepSeek：字符串金额转数、分项与可用状态原样保留', () => {
    const balances = parseDeepseekBalance({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '87.22', granted_balance: '0.00', topped_up_balance: '87.22' }],
    })
    expect(balances).toHaveLength(1)
    expect(balances[0]).toMatchObject({ currency: 'CNY', available: 87.22, granted: 0, toppedUp: 87.22, usable: true, negative: false })
  })

  it('DeepSeek：没有可识别余额时报「结构不符」，不返回 0', () => {
    expect(() => parseDeepseekBalance({ is_available: true, balance_infos: [] })).toThrow(/没有可识别的余额字段/)
  })

  it('Kimi：可用 = 现金 + 代金券，业务码非 0 视为失败', () => {
    const balances = parseMoonshotBalance({
      code: 0,
      data: { available_balance: 69.891975, voucher_balance: 0, cash_balance: 69.891975 },
      scode: '0x0',
      status: true,
    })
    expect(balances[0]).toMatchObject({ currency: 'CNY', available: 69.891975, toppedUp: 69.891975, granted: 0 })
    expect(() => parseMoonshotBalance({ code: 401, data: {} })).toThrow(/业务错误码/)
  })

  it('OpenRouter：余额 = 总额 − 累计消耗；缺总额字段报结构不符', () => {
    const balances = parseOpenRouterCredits({ data: { total_credits: 140, total_usage: 133.682187974 } })
    expect(balances[0]?.available).toBeCloseTo(6.317812026, 6)
    expect(balances[0]?.toppedUp).toBe(140)
    expect(() => parseOpenRouterCredits({ data: { total_usage: 1 } })).toThrow(/没有总额度字段/)
  })

  it('OpenRouter：Key 限额与账户余额分开表达，未设限额时两者都是 null', () => {
    const key = parseOpenRouterKey({
      data: { label: 'sk-or-...', is_management_key: false, is_provisioning_key: false, limit: null, limit_remaining: null, usage: 127.64 },
    })
    expect(key).toMatchObject({ limit: null, limitRemaining: null, management: false })
    expect(parseOpenRouterKey({ data: { limit: 20, limit_remaining: 12.5, is_management_key: true } }))
      .toMatchObject({ limit: 20, limitRemaining: 12.5, management: true })
  })

  it('OpenCode Go：新版三周期（百分比 + ISO 重置时间）', () => {
    const now = Date.parse('2026-09-14T15:40:00.000Z')
    const windows = parseOpencodeGoUsage({
      usage: {
        rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-09-14T16:20:49.879Z' },
        weekly: { status: 'ok', percent: 40, resetsAt: '2026-09-21T00:00:00.879Z' },
        monthly: { status: 'ok', percent: 64, resetsAt: '2026-10-10T15:24:10.879Z' },
      },
    }, now)
    expect(windows.map(window => window.kind)).toEqual(['rolling', 'weekly', 'monthly'])
    expect(windows[0]).toMatchObject({ percentUsed: 100, percentRemaining: 0, status: 'rate-limited', awaitingUpdate: false })
    expect(windows[1]?.percentRemaining).toBe(60)
    expect(windows[1]?.resetsAt).toBe(Date.parse('2026-09-21T00:00:00.879Z'))
    // 三个周期互不相加：只逐条给出百分比。
    expect(windows).toHaveLength(3)
  })

  it('OpenCode Go：重置时间已过时标注「等待供应商更新」，不自行恢复满额', () => {
    const now = Date.parse('2026-09-14T17:00:00.000Z')
    const windows = parseOpencodeGoUsage({
      usage: { rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-09-14T16:20:49.879Z' } },
    }, now)
    expect(windows[0]?.awaitingUpdate).toBe(true)
    expect(windows[0]?.percentRemaining).toBe(0)
  })

  it('OpenCode Go：兼容初版 `*Usage` 形状（resetInSec / usagePercent）', () => {
    const windows = parseOpencodeGoUsage({
      rollingUsage: { status: 'ok', resetInSec: 8940, usagePercent: 42 },
      weeklyUsage: { status: 'ok', resetInSec: 400_000, usagePercent: 10 },
    })
    expect(windows.map(window => window.kind)).toEqual(['rolling', 'weekly'])
    expect(windows[0]).toMatchObject({ percentUsed: 42, resetInSec: 8940 })
  })

  it('OpenCode Go：两种形状都认不出时报结构不符', () => {
    expect(() => parseOpencodeGoUsage({ usage: {} })).toThrow(/没有可识别的用量周期/)
  })

  it('火山方舟 Agent Plan：四个 AFP 周期逐条展示、绝不相加', () => {
    const now = 1_791_000_000_000
    const windows = parseArkAfpUsage(fixture('ark-afp-usage').result, now)
    expect(windows.map(window => window.kind)).toEqual(['rolling', 'daily', 'weekly', 'monthly'])
    // AFP 是套餐积分，不是金额——单位必须如实标出，否则会被当成钱。
    expect(windows.every(window => window.unit === 'AFP')).toBe(true)
    expect(windows[0]).toMatchObject({ usedAmount: 4936.7126, totalAmount: 10000, percentUsed: 49, percentRemaining: 51, status: 'ok' })
    // 已用为 0 就是 0（不是「读不到」）；百分比由金额算出，两边自洽。
    expect(windows[1]).toMatchObject({ usedAmount: 0, totalAmount: 50000, percentUsed: 0 })
    expect(windows[2]).toMatchObject({ percentUsed: 33, percentRemaining: 67 })
    expect(windows[3]).toMatchObject({ percentUsed: 49, percentRemaining: 51 })
    // 厂家给的毫秒重置时间原样透出，不做「修正」。
    expect(windows[0]?.resetsAt).toBe(fixture('ark-afp-usage').result.AFPFiveHour.ResetTime)
    expect(windows.every(window => window.resetInSec === null)).toBe(true)
    expect(planTypeOf(fixture('ark-afp-usage').result)).toBe('medium')
  })

  it('火山方舟 Agent Plan：连一个周期都认不出时报结构不符', () => {
    expect(() => parseArkAfpUsage({ Nope: 1 })).toThrow(/没有可识别的 AFP 周期/)
  })

  it('火山引擎账户余额：字符串金额转数、现金额作充值额、不伪造赠送额', () => {
    const { balances, note } = parseVolcBalance(fixture('volc-billing-balance').result)
    expect(balances).toHaveLength(1)
    expect(balances[0]).toMatchObject({ currency: 'CNY', available: 23.16, toppedUp: 23.16, granted: null, usable: true })
    // 没有欠费/信用额度/冻结时不堆无意义的说明。
    expect(note).toBeNull()
    expect(() => parseVolcBalance({})).toThrow(/没有可用余额字段/)
  })

  it('Ollama 云：订阅额度落成周期窗口，赠送与充值分列不合并', () => {
    const parsed = parseOllamaBalance(fixture('ollama-balance').body, 1_791_000_000_000)
    expect(parsed.windows).toHaveLength(1)
    expect(parsed.windows[0]).toMatchObject({ kind: 'monthly', unit: 'USD', usedAmount: 59.03427, totalAmount: 60 })
    expect(parsed.windows[0]?.resetsAt).toBe(Date.parse('2026-10-16T14:35:30Z'))
    expect(parsed.balances[0]).toMatchObject({ available: 0.96573, granted: 0.96573, toppedUp: 0 })

    const topped = parseOllamaBalance(fixture('ollama-balance-topped-up').body, 1_791_000_000_000)
    expect(topped.balances[0]).toMatchObject({ available: 85.5, granted: 60, toppedUp: 25.5 })
  })

  it('Command Code：两把锁各自成窗口，resetAt=0 视为无重置时间', () => {
    const parsed = parseCommandCodeCredits(fixture('commandcode-credits').body)
    // 上限为 0 的沙箱窗口不展示（0 分钟上限不是「额度」）。
    expect(parsed.windows.map(window => window.kind)).toEqual(['rolling', 'weekly'])
    expect(parsed.windows[0]).toMatchObject({ usedAmount: 0, totalAmount: 14, unit: 'USD', resetsAt: null })
    // 三笔余额都是「还剩多少」，合计即可用余额。
    expect(parsed.balances[0]).toMatchObject({ currency: 'USD', available: 0.1166577984, granted: 0.1166577984, toppedUp: 0 })

    const active = parseCommandCodeCredits(fixture('commandcode-window-active').body)
    expect(active.windows.map(window => window.percentUsed)).toEqual([25, 60, 20])
    expect(active.windows.at(-1)).toMatchObject({ label: '沙箱（分钟）', unit: '分钟', totalAmount: 60 })
    expect(active.windows.some(window => window.unit === '分钟' && window.totalAmount === 60)).toBe(true)
    expect(active.balances[0]).toMatchObject({ available: 58.5, granted: 48.5, toppedUp: 10 })
  })

  it('Command Code：套餐计费周期来自订阅接口，起止照抄且「到期不续」单独透出', () => {
    const subscription = parseCommandCodeSubscription(fixture('commandcode-subscription').body)
    // 额度接口没有月度信息，套餐「买到哪天」只能从 subscriptions 拿；起止是厂商下发的账单周期。
    expect(commandCodeBillingCycle(subscription)).toMatchObject({
      start: Date.parse('2026-10-15T17:41:49.000Z'),
      end: Date.parse('2026-11-15T17:41:49.000Z'),
      label: 'GOAT 套餐',
      cancelAtPeriodEnd: false,
    })

    const canceled = commandCodeBillingCycle(parseCommandCodeSubscription(fixture('commandcode-subscription-canceled').body))
    // 周额度会重置、套餐到期不会——这一位丢了就会把「还剩 10 天」读成「10 天后自动续」。
    expect(canceled?.cancelAtPeriodEnd).toBe(true)
    const note = commandCodeNote(null, canceled, null)
    expect(note).toContain('到期不续')
    expect(note).toContain('额度不会像周窗口那样重置')
    expect(note).toContain('/alpha/billing/subscriptions')

    // 起止缺一半、结束早于开始：都不给计费周期，绝不拿窗口剩余顶替。
    expect(commandCodeBillingCycle({ planId: null, status: 'active', periodStart: 1, periodEnd: null, cancelAtPeriodEnd: null })).toBeNull()
    expect(commandCodeBillingCycle({ planId: null, status: 'active', periodStart: 2, periodEnd: 1, cancelAtPeriodEnd: null })).toBeNull()
    // 没有订阅（200 + data=null）是「没有周期」而不是查询失败。
    expect(parseCommandCodeSubscription(fixture('commandcode-subscription-none').body)).toBeNull()
  })

  it('智谱：HTTP 200 但业务码非 200 必须报错，不显示成 0', () => {
    const { balances, note } = parseZhipuBalance(fixture('zhipu-balance').body)
    expect(balances[0]).toMatchObject({ currency: 'CNY', available: 150.724800845 })
    // 累计充值/赠送是历史值，不是余额的两个半边——放进分项会读成「账户里有 400 元」。
    expect(balances[0]).toMatchObject({ toppedUp: null, granted: null })
    expect(note).toContain('累计充值 400')
    expect(note).toContain('不是当前余额')

    expect(() => parseZhipuBalance(fixture('zhipu-balance-missing').body)).toThrow(AccountQueryError)
    expect(() => parseZhipuBalance(fixture('zhipu-balance-missing').body)).toThrow(/接口不存在/)
  })

  it('Codex：周期由窗口时长决定身份，reset_at 的 unix 秒换成毫秒', () => {
    const parsed = parseCodexUsage(fixture('codex-usage-weekly').body)
    // 本机账号只有 primary_window 且是 604800 秒——按槽位名当「5 小时」是错的。
    expect(parsed.windows.map(window => window.kind)).toEqual(['weekly'])
    expect(parsed.windows[0]).toMatchObject({ percentUsed: 73, percentRemaining: 27, resetsAt: 1_792_215_730_000 })
    // 接口只给百分比，就不编造金额。
    expect(parsed.windows[0]).toMatchObject({ usedAmount: null, totalAmount: null, remainingAmount: null, unit: null })
    expect(parsed.balances).toEqual([])

    const two = parseCodexUsage(fixture('codex-usage-two-windows').body)
    expect(two.windows.map(window => window.kind)).toEqual(['rolling', 'weekly', 'weekly'])
    // 代码评审是独立的锁，带前缀、不混进主限流。
    expect(two.windows.map(window => window.label)).toEqual(['滚动（5 小时）', '每周', '代码评审 · 每周'])
    // 起点 = 终点 − 供应商给的窗口时长（18000 秒），精确值、不标「约」。
    expect(two.windows[0].startsAt).toBe(two.windows[0].resetsAt! - 18_000 * 1000)
    expect(two.windows[0].startsAtApproximate).toBe(false)
    expect(two.balances[0]).toMatchObject({ currency: 'USD', available: 12.5 })
  })

  it('Codex：一个窗口与余额都读不到时报结构不符', () => {
    expect(() => parseCodexUsage({ rate_limit: {}, credits: {} })).toThrow(/没有可识别的限流窗口/)
  })

  it('Cline：余额是微美元整数，负值原样表达为欠费', () => {
    // -213825 微美元 = −$0.213825，与接口自己的 402 文案 `$-0.21` 一致。
    expect(parseClineBalance(fixture('cline-balance').body)).toBe(-213_825)
    expect(clineBalance(-0.213825)).toMatchObject({ currency: 'USD', available: -0.213825, negative: true })
    expect(clineBalance(5)).toMatchObject({ negative: false })
    expect(() => parseClineBalance({ data: {} })).toThrow(/没有 balance/)
  })

  it('Cline：账号 id 取自 data.id，缺失时报结构不符', () => {
    expect(parseClineUser(fixture('cline-me').body)).toBe('usr-00000000000000000000000000')
    expect(() => parseClineUser({ data: {} })).toThrow(/没有账号 id/)
  })

  it('Cline：扣费只认 creditsUsed，costUsd 只是参考价值', () => {
    const activity = summarizeClineUsages(fixture('cline-usages').body)
    // 三行：两行订阅内（creditsUsed=0）、一行按量（384208 微美元）。
    expect(activity).toMatchObject({ calls: 3, covered: 2, metered: 1 })
    expect(activity?.charged).toBeCloseTo(0.384208, 6)
    // 参考价值 = costUsd 之和；它比实际扣费大两个数量级，被当成支出就会虚报。
    expect(activity?.reference).toBeCloseTo(38.657631, 6)
    expect(activity?.reference).toBeGreaterThan((activity?.charged ?? 0) * 10)
    // 新账号/结构不符都只是「没有活动」，不是查询失败。
    expect(summarizeClineUsages({ data: { items: [] } })).toBeNull()
    expect(summarizeClineUsages({ data: {} })).toBeNull()
  })

  it('Cline：欠费与「订阅不受影响」必须同时说清，并披露通道口径风险', () => {
    const activity = summarizeClineUsages(fixture('cline-usages').body)
    const note = clineNote(-0.213825, activity)
    expect(note).toMatch(/欠费/u)
    expect(note).toMatch(/402/u)
    expect(note).toMatch(/cline-pass\/\*/u)
    // 报表把 cline 通道整体记订阅，出现按量模型时必须告警而不是静默少算。
    expect(note).toMatch(/少算支出/u)
    // 三个周期是三把独立的锁，说明里不能暗示可以相加。
    expect(note).toMatch(/三把独立的锁/u)
    expect(note).toMatch(/绝不相加/u)
  })

  it('Cline：周期额度走 me/plan/usage-limits，percentUsed 是「已用」', () => {
    const windows = parseClineUsageLimits(fixture('cline-usage-limits').body, 1_791_000_000_000)
    // 三个窗口按固定顺序给出，身份与展示名一一对应。
    expect(windows.map(window => [window.kind, window.label])).toEqual([
      ['rolling', '滚动（5 小时）'],
      ['weekly', '每周'],
      ['monthly', '每月'],
    ])
    // 23% 已用 ⇒ 77% 剩余（供应商给的是已用，换算只做一次）。
    expect(windows[1]).toMatchObject({ percentUsed: 23, percentRemaining: 77 })
    expect(windows[2]).toMatchObject({ percentUsed: 11, percentRemaining: 89 })
    expect(windows[1].resetsAt).toBe(Date.parse('2026-10-20T07:00:11.041648666Z'))
    // five_hour 刚重置时接口**不带** resetsAt：不许编造，也不许判成「等待更新」。
    expect(windows[0]).toMatchObject({ percentUsed: 0, percentRemaining: 100, resetsAt: null, awaitingUpdate: false })
    // 只给百分比，就不编造金额。
    expect(windows[0]).toMatchObject({ usedAmount: null, totalAmount: null, remainingAmount: null, unit: null })
    // 起点：额度窗口接口不给窗口起点，适配器也不借用 /plan 的账单周期起点（两套口径），
    // 由展示层按窗口长推导；账单周期由 billingCycleOf 单独承载。
    expect(windows.map(window => window.startsAt)).toEqual([null, null, null])
    // 100% 已用才算限流。
    const full = parseClineUsageLimits({
      data: { limits: [{ type: 'weekly', percentUsed: 100, resetsAt: '2026-10-20T07:00:11Z' }] },
    }, 1_791_000_000_000)
    expect(full[0]).toMatchObject({ status: 'rate-limited', percentRemaining: 0 })
    // 结构不符时返回空数组（由适配器决定怎么说明），不抛错。
    expect(parseClineUsageLimits({ data: {} })).toEqual([])
    expect(parseClineUsageLimits({ data: { limits: [{ type: 'unknown', percentUsed: 5 }] } })).toEqual([])
  })

  it('Cline：套餐名/周期/取消时间取自 me/plan，字段缺失不抛错', () => {
    const plan = parseClinePlan(fixture('cline-plan').body)
    expect(plan).toMatchObject({ planName: 'Cline Pass (Monthly)', interval: 'Monthly', active: true })
    expect(plan.periodStart).toBe(Date.parse('2026-10-13T06:42:54Z'))
    expect(plan.periodEnd).toBe(Date.parse('2026-11-13T06:42:54Z'))
    expect(plan.cancelAt).toBe(Date.parse('2026-11-13T06:42:54Z'))
    // 只有 canceledAt 没有 cancelAt ⇒ 取消被撤回，不算排定取消。
    const resumed = parseClinePlan({
      data: { plan: { displayName: 'Cline Pass (Monthly)' }, canceledAt: '2026-10-13T06:44:00Z' },
    })
    expect(resumed.cancelAt).toBeNull()
    expect(parseClinePlan({})).toMatchObject({ planName: null, interval: null, periodStart: null, periodEnd: null, cancelAt: null, active: false })
    // 计费周期与三条额度窗口是两个口径：套餐按月（10-13 → 11-13），窗口按 5 小时/周/月滚动。
    expect(clineBillingCycle(plan)).toEqual({
      start: Date.parse('2026-10-13T06:42:54Z'),
      end: Date.parse('2026-11-13T06:42:54Z'),
      label: 'Cline Pass (Monthly)',
    })
    expect(clineBillingCycle(null)).toBeNull()
    // 有套餐信息时说明里点名套餐与到期日；有排定取消时点名取消。
    const note = clineNote(-0.213825, null, plan)
    expect(note).toMatch(/Cline Pass \(Monthly\)/u)
    expect(note).toMatch(/已排定取消/u)
  })

  it('Cline：周期额度查询失败时如实点名，不静默少画三条周期条', () => {
    const note = clineNote(0.79, null, null, '查询超时（10000ms）')
    expect(note).toMatch(/周期额度读取失败/u)
    expect(note).toMatch(/查询超时/u)
    expect(note).toMatch(/余额与最近活动照常/u)
    // 成功路径不该出现失败文案。
    expect(clineNote(0.79, null, null, null)).not.toMatch(/读取失败/u)
  })

  it('契约完整性：每个适配器产出的每个字段都必须显式存在', () => {
    // 这条断言是补的漏：OpenCode Go 适配器当时漏写了 usedAmount / totalAmount，
    // 运行时成了 undefined（不是 null），渲染层判 `=== null` 就把「没有金额」
    // 显示成了「已用 — / —」——看起来像有数据，其实是空的。
    const windowFields = [
      'kind', 'label', 'percentUsed', 'percentRemaining', 'usedAmount', 'totalAmount',
      'remainingAmount', 'unit', 'resetsAt', 'resetInSec', 'startsAt', 'startsAtApproximate',
      'status', 'awaitingUpdate',
    ]
    const balanceFields = [
      'currency', 'available', 'toppedUp', 'granted', 'usable', 'keyLimit', 'keyLimitRemaining', 'negative',
    ]
    const windows = [
      ...parseOpencodeGoUsage(fixture('opencode-go-usage'), 1_791_000_000_000),
      ...parseArkAfpUsage(fixture('ark-afp-usage').result, 1_791_000_000_000),
      ...parseOllamaBalance(fixture('ollama-balance').body, 1_791_000_000_000).windows,
      ...parseCommandCodeCredits(fixture('commandcode-credits').body).windows,
      ...parseCodexUsage(fixture('codex-usage-two-windows').body).windows,
      ...parseClineUsageLimits(fixture('cline-usage-limits').body, 1_791_000_000_000),
    ]
    expect(windows.length).toBeGreaterThan(10)
    for (const window of windows) {
      for (const field of windowFields) expect(Object.hasOwn(window, field), `${window.label} 缺 ${field}`).toBe(true)
    }
    const balances = [
      ...parseVolcBalance(fixture('volc-billing-balance').result).balances,
      ...parseZhipuBalance(fixture('zhipu-balance').body).balances,
      ...parseDeepseekBalance(fixture('deepseek-balance').body),
      ...parseMoonshotBalance(fixture('moonshot-balance').body),
      ...parseOpenRouterCredits(fixture('openrouter-credits').body),
    ]
    for (const balance of balances) {
      for (const field of balanceFields) expect(Object.hasOwn(balance, field), `${balance.currency} 余额缺 ${field}`).toBe(true)
    }
  })
})

describe('账户目录（供应商 → 账户 → 通道）', () => {
  /** 建一个读不到覆盖文件的目录（只看出厂声明）。 */
  function builtinCatalog(): AccountsCatalog {
    return new AccountsCatalog('Z:/__no_such_home__', ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS)
  }

  it('出厂声明覆盖全部模型路由，且每条通道只归一个账户', () => {
    const definitions = builtinCatalog().definitions()
    const channels = definitions.accounts.flatMap(account => account.channels)
    for (const channel of ALL_CHANNELS) expect(channels).toContain(channel)
    // 通道既不能漏（漏了就没额度可看），也不能重复（重复会把同一份额度算两遍）。
    expect(new Set(channels).size).toBe(channels.length)
    expect(definitions.accounts).toHaveLength(ALL_IDS.length)
    expect(definitions.warnings).toEqual([])
  })

  it('共用同一个付费账户的多条通道合并成一个账户', () => {
    const byId = new Map(builtinCatalog().definitions().accounts.map(account => [account.id, account]))
    // chat 与 auto 两条路由共用一份 Agent Plan 订阅。
    expect(byId.get('ark-plan')?.channels).toEqual(['ark', 'ark-auto'])
    // Command Code 的两条协议路由同 Key 同计费账户；OpenCode Go 的两条同 Key。
    expect(byId.get('commandcode')?.channels).toEqual(['commandcode', 'commandcode-claude'])
    expect(byId.get('opencode-go')?.channels).toEqual(['opencode-go', 'opencode-go-union-alpha'])
    // 网关与 Codex 指向同一个 ChatGPT 账户（account_id 实测一致），合并后只查一次。
    expect(byId.get('openai-codex')?.channels).toEqual(['openai-codex', 'cliproxy'])
  })

  it('可查账户声明了适配器，不可查账户必须给出原因', () => {
    const byId = new Map(builtinCatalog().definitions().accounts.map(account => [account.id, account]))
    expect(byId.get('opencode-go')?.adapter).toBe('opencode-go-usage')
    expect(byId.get('commandcode')?.adapter).toBe('commandcode-credits')
    expect(byId.get('ark-plan')?.adapter).toBe('ark-afp-usage')
    expect(byId.get('ark-api')?.adapter).toBe('volc-billing-balance')
    expect(byId.get('zhipu')?.adapter).toBe('zhipu-balance')
    expect(byId.get('ollama-cloud')?.adapter).toBe('ollama-balance')
    expect(byId.get('openai-codex')?.adapter).toBe('codex-usage')
    expect(byId.get('cline')?.adapter).toBe('cline-credits')
    expect(byId.get('cline')?.channels).toEqual(['cline'])
    // 声明了适配器就必须声明「凭据从哪来」，否则查询必然落到未配置。
    for (const account of byId.values()) {
      if (account.adapter === 'none') continue
      const hasCredential = account.credentialRefs.length > 0 || account.recordKey !== null
      expect(hasCredential, `${account.id} 缺少凭据声明`).toBe(true)
    }
    // 当前出厂账户都已接入适配器；自定义账户可在 accounts.json 里声明 adapter: none。
    const unsupported = [...byId.values()].filter(account => account.adapter === 'none')
    expect(unsupported.map(account => account.id)).toEqual([])
  })

  it('AK/SK 型账户声明配对凭据，OAuth 型账户声明授权记录', () => {
    const byId = new Map(builtinCatalog().definitions().accounts.map(account => [account.id, account]))
    for (const id of ['ark-plan', 'ark-api']) {
      expect(byId.get(id)?.credentialRefs).toEqual(['ARK_ACCESS_KEY_ID'])
      expect(byId.get(id)?.secretRefs).toEqual(['ARK_SECRET_ACCESS_KEY'])
    }
    expect(byId.get('openai-codex')?.recordKey).toBe('llm-pi-ai/openai-codex')
    expect(byId.get('openai-codex')?.recordField).toBe('access')
    // 其余账户两种来源都不该声明——声明了就会去解析一个不存在的凭据。
    const oauth = [...byId.values()].filter(account => account.recordKey !== null)
    expect(oauth.map(account => account.id)).toEqual(['openai-codex', 'xai-subscription'])
  })

  it('accounts.json 覆盖生效：改名、换凭据、调阈值、隐藏账户', () => {
    const home = makeHome({
      defaults: { refreshMs: 120_000, timeoutMs: 4_000 },
      disabled: ['zhipu'],
      accounts: {
        'opencode-go': { name: '我的 Go 订阅', credentialRefs: ['MY_GO_KEY'], thresholds: { warn: 30, critical: 15 }, refreshMs: 90_000 },
      },
    })
    const definitions = new AccountsCatalog(home, ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS).definitions()
    const card = definitions.accounts.find(account => account.id === 'opencode-go')
    expect(card?.name).toBe('我的 Go 订阅')
    expect(card?.credentialRefs).toEqual(['MY_GO_KEY'])
    expect(card?.thresholds).toEqual({ warn: 30, critical: 15 })
    expect(card?.refreshMs).toBe(90_000)
    expect(definitions.defaults).toEqual({ refreshMs: 120_000, timeoutMs: 4_000 })
    expect(definitions.accounts.map(account => account.id)).not.toContain('zhipu')
  })

  it('签名类账户禁止改基址：改了必然验签失败，要在配置阶段就拦下并告警', () => {
    const home = makeHome({
      accounts: {
        'ark-plan': { baseUrl: 'https://evil.example.com' },
        'deepseek-official': { baseUrl: 'https://mirror.example.com' },
      },
    })
    const definitions = new AccountsCatalog(home, ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS).definitions()
    const byId = new Map(definitions.accounts.map(account => [account.id, account]))
    expect(byId.get('ark-plan')?.baseUrl).toBeNull()
    expect(definitions.warnings.some(warning => warning.includes('ark-plan'))).toBe(true)
    // 非签名类账户仍可按需改基址（镜像/代理场景）。
    expect(byId.get('deepseek-official')?.baseUrl).toBe('https://mirror.example.com')
  })

  it('非法配置降级并告警：未知适配器、非 https 控制台、阈值倒挂、重复通道', () => {
    const home = makeHome({
      accounts: {
        zhipu: { adapter: 'no-such-adapter' },
        openrouter: { consoleUrl: 'http://example.com/x', thresholds: { warn: 5, critical: 20 } },
        'deepseek-official': { channels: ['opencode-go'] },
      },
    })
    const definitions = new AccountsCatalog(home, ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS).definitions()
    const byId = new Map(definitions.accounts.map(account => [account.id, account]))
    expect(byId.get('zhipu')?.adapter).toBe('none')
    expect(byId.get('openrouter')?.consoleUrl).toBeNull()
    expect(byId.get('openrouter')?.thresholds).toEqual({ warn: 21, critical: 20 })
    expect(byId.get('deepseek-official')?.channels).toEqual([])
    expect(definitions.warnings.length).toBeGreaterThanOrEqual(3)
  })

  it('覆盖文件损坏时退回出厂声明并记警告', () => {
    const dir = mkdtempSync(join(tmpdir(), 'szg-acct-bad-'))
    mkdirSync(join(dir, 'szg-token-report'), { recursive: true })
    writeFileSync(join(dir, 'szg-token-report', 'accounts.json'), '{ not json', 'utf8')
    const definitions = new AccountsCatalog(dir, ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS).definitions()
    expect(definitions.accounts.length).toBeGreaterThan(0)
    expect(definitions.warnings.some(warning => warning.includes('解析失败'))).toBe(true)
  })
})

describe('账户服务状态机', () => {
  /**
   * 建一个只含指定账户的服务。
   * @param id - 账户 id。
   * @param routes - fetch 路由表。
   * @param values - 凭据表。
   * @param now - 时间源。
   * @param records - 凭据记录表（OAuth 类订阅用）。
   * @returns 服务实例。
   */
  function serviceFor(
    id: string,
    routes: Record<string, unknown>,
    values: Record<string, string>,
    now: () => number = () => Date.now(),
    records: Record<string, unknown> = {},
  ): AccountService {
    return new AccountService({
      catalog: catalogOnly(id),
      credentials: () => credentialStub(values, records),
      fetchImpl: fetchStub(routes),
      now,
    })
  }

  it('未配置凭据：状态是 unconfigured，不落到「查询失败」', async () => {
    const service = serviceFor('deepseek-official', {}, {})
    const outcome = await service.refresh({ force: true })
    const card = outcome.data.accounts[0] as AccountCard
    expect(card.status).toBe('unconfigured')
    expect(card.message).toContain('DEEPSEEK_API_KEY')
    expect(card.balances).toEqual([])
  })

  it('OpenDesign 没有控制台身份：不拿推理密钥查额度，状态 unconfigured', async () => {
    const service = serviceFor('opendesign', {}, { OPENDESIGN_API_KEY: 'user_x' })
    const outcome = await service.refresh({ force: true })
    const card = outcome.data.accounts[0] as AccountCard
    expect(card.status).toBe('unconfigured')
    expect(card.message).toContain('OPENDESIGN_CONTROL_KEY')
  })

  it('配对凭据（AK/SK）：缺任一半都算未配置，且提示要点名缺的是哪个', async () => {
    const routes = { 'volcengineapi.com': { Result: { AvailableBalance: '23.16', Currency: 'CNY' } } }
    // 只有 AK：不能发请求，也不能显示 0。
    const half = await serviceFor('ark-api', routes, { ARK_ACCESS_KEY_ID: 'ak-only' }).refresh({ force: true })
    const halfCard = half.data.accounts[0] as AccountCard
    expect(halfCard.status).toBe('unconfigured')
    expect(halfCard.message).toContain('ARK_SECRET_ACCESS_KEY')
    expect(halfCard.balances).toEqual([])

    // 两半齐了才走查询。
    const full = await serviceFor('ark-api', routes, { ARK_ACCESS_KEY_ID: 'ak', ARK_SECRET_ACCESS_KEY: 'sk' }).refresh({ force: true })
    const fullCard = full.data.accounts[0] as AccountCard
    expect(fullCard.status).toBe('live')
    expect(fullCard.balances[0]?.available).toBe(23.16)
  })

  it('OAuth 类订阅：令牌从凭据记录里按字段路径取，未登录时提示去登录', async () => {
    const usage = fixture('codex-usage-weekly').body
    const routes = { '/backend-api/wham/usage': usage }
    const loggedOut = await serviceFor('openai-codex', routes, {}).refresh({ force: true })
    const outCard = loggedOut.data.accounts[0] as AccountCard
    expect(outCard.status).toBe('unconfigured')
    // 提示必须指向「授权记录」，而不是让用户去找一个根本不存在的环境变量。
    expect(outCard.message).toContain('llm-pi-ai/openai-codex')
    expect(outCard.recordKey).toBe('llm-pi-ai/openai-codex')
    expect(outCard.credentialRefs).toEqual([])

    const loggedIn = await serviceFor('openai-codex', routes, {}, () => Date.now(), {
      'llm-pi-ai/openai-codex': { kind: 'grant', payload: { type: 'oauth', access: 'token-abc' } },
    }).refresh({ force: true })
    const inCard = loggedIn.data.accounts[0] as AccountCard
    expect(inCard.status).toBe('live')
    expect(inCard.windows[0]).toMatchObject({ kind: 'weekly', percentRemaining: 27 })
  })

  it('Codex 地区受限：403 说清是代理问题，而不是「没有订阅」', async () => {
    const service = serviceFor(
      'openai-codex',
      { '/backend-api/wham/usage': { status: 403, body: { error: { code: 'unsupported_country_region_territory' } } } },
      {},
      () => Date.now(),
      { 'llm-pi-ai/openai-codex': { kind: 'grant', payload: { access: 'token-abc' } } },
    )
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('forbidden')
    expect(card.message).toContain('地区')
  })

  it('凭据服务晚于本插件挂载也能解析（getter 逐次取，不在加载时冻结）', async () => {
    let mounted = false
    const service = new AccountService({
      catalog: catalogOnly('deepseek-official'),
      credentials: () => (mounted ? credentialStub({ DEEPSEEK_API_KEY: 'sk-late' }) : undefined),
      fetchImpl: fetchStub({
        '/user/balance': { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '3', granted_balance: '0', topped_up_balance: '3' }] },
      }),
    })
    // 服务尚未挂载：此时连环境变量都没有，只能如实报「未配置」。
    expect(((await service.refresh({ force: true })).data.accounts[0] as AccountCard).status).toBe('unconfigured')
    mounted = true
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('live')
    expect(card.balances[0]?.available).toBe(3)
  })

  it('查询成功：状态 live 并带上余额与更新时间', async () => {
    const service = serviceFor(
      'deepseek-official',
      { '/user/balance': { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.5', granted_balance: '0', topped_up_balance: '1.5' }] } },
      { DEEPSEEK_API_KEY: 'sk-test' },
      () => 1_000_000,
    )
    const outcome = await service.refresh({ force: true })
    const card = outcome.data.accounts[0] as AccountCard
    expect(card.status).toBe('live')
    expect(card.fetchedAt).toBe(1_000_000)
    expect(card.balances[0]?.available).toBe(1.5)
  })

  it('限流：状态 throttled，且不把 429 当成 0 余额', async () => {
    const service = serviceFor('deepseek-official', { '/user/balance': { status: 429 } }, { DEEPSEEK_API_KEY: 'sk-test' })
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('throttled')
    expect(card.balances).toEqual([])
    expect(card.message).toContain('限流')
  })

  it('失败但有旧数据：状态 stale 并保留上次的值', async () => {
    let failing = false
    const service = new AccountService({
      catalog: catalogOnly('deepseek-official'),
      credentials: () => credentialStub({ DEEPSEEK_API_KEY: 'sk-test' }),
      fetchImpl: async () => (failing
        ? new Response('{}', { status: 500 })
        : new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '9.99', granted_balance: '0', topped_up_balance: '9.99' }] }), { status: 200 })),
    })
    await service.refresh({ force: true })
    failing = true
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('stale')
    expect(card.balances[0]?.available).toBe(9.99)
    expect(card.message).toContain('HTTP 500')
  })

  it('最小刷新间隔内跳过，force 可越过', async () => {
    let calls = 0
    const service = new AccountService({
      catalog: catalogOnly('deepseek-official'),
      credentials: () => credentialStub({ DEEPSEEK_API_KEY: 'sk-test' }),
      fetchImpl: async () => {
        calls += 1
        return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1', granted_balance: '0', topped_up_balance: '1' }] }), { status: 200 })
      },
    })
    await service.refresh({ force: true })
    const skipped = await service.refresh()
    expect(skipped.skipped).toContain('deepseek-official')
    expect(calls).toBe(1)
    await service.refresh({ force: true })
    expect(calls).toBe(2)
  })

  it('并发刷新合并成一次上游请求', async () => {
    let calls = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolveGate) => { release = resolveGate })
    const service = new AccountService({
      catalog: catalogOnly('deepseek-official'),
      credentials: () => credentialStub({ DEEPSEEK_API_KEY: 'sk-test' }),
      fetchImpl: async () => {
        calls += 1
        await gate
        return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '2', granted_balance: '0', topped_up_balance: '2' }] }), { status: 200 })
      },
    })
    const first = service.refresh({ force: true })
    const second = service.refresh({ force: true })
    await new Promise(resolveTick => setTimeout(resolveTick, 0))
    release?.()
    await Promise.all([first, second])
    expect(calls).toBe(1)
  })

  it('凭据更换后旧数据作废：不把上一个账户的余额留在卡上', async () => {
    const values: Record<string, string> = { DEEPSEEK_API_KEY: 'key-one' }
    const service = new AccountService({
      catalog: catalogOnly('deepseek-official'),
      credentials: () => credentialStub(values),
      fetchImpl: async () => new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100', granted_balance: '0', topped_up_balance: '100' }] }), { status: 200 }),
    })
    await service.refresh({ force: true })
    expect((await service.snapshot()).accounts[0]?.balances[0]?.available).toBe(100)
    // 换 Key 后立刻快照：旧值必须消失（否则会把旧账户的余额显示成当前账户的）。
    values['DEEPSEEK_API_KEY'] = 'key-two'
    const after = (await service.snapshot()).accounts[0] as AccountCard
    expect(after.balances).toEqual([])
    expect(after.status).toBe('pending')
    // 删除 Key：状态回到「未配置」，旧值同样不得残留。
    delete values['DEEPSEEK_API_KEY']
    const cleared = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(cleared.status).toBe('unconfigured')
    expect(cleared.balances).toEqual([])
  })

  it('OpenCode Go：403 EntitlementError 翻成「没有该订阅」，不被当成无权限', async () => {
    const service = serviceFor(
      'opencode-go',
      { '/zen/go/v1/usage': { status: 403, body: { type: 'error', error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } } } },
      { OPENCODE_GO_API_KEY: 'sk-go' },
    )
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('forbidden')
    expect(card.message).toContain('没有 OpenCode Go 订阅')
    // 消息里不得出现上游响应体或密钥。
    expect(card.message).not.toContain('EntitlementError')
    expect(card.message).not.toContain('sk-go')
  })

  it('Command Code：套餐周期落到卡片，「到期不续」不被归一化吞掉', async () => {
    const service = serviceFor('commandcode', {
      '/alpha/billing/credits': fixture('commandcode-credits').body,
      '/alpha/billing/subscriptions': fixture('commandcode-subscription-canceled').body,
    }, { COMMANDCODE_API_KEY: 'user_test' })
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('live')
    // 计费周期与额度窗口是两套口径：卡片同时拥有两者，谁也不顶替谁。
    expect(card.billingCycle).toMatchObject({
      start: Date.parse('2026-10-11T04:54:52.000Z'),
      end: Date.parse('2026-11-11T04:54:52.000Z'),
      label: 'GOAT 套餐',
      cancelAtPeriodEnd: true,
    })
    expect(card.windows.map(window => window.kind)).toEqual(['rolling', 'weekly'])
    expect(card.note).toContain('到期不续')
  })

  it('Command Code：周期接口挂了只少一行，额度照常且整卡不变失败', async () => {
    const service = serviceFor('commandcode', {
      '/alpha/billing/credits': fixture('commandcode-credits').body,
      '/alpha/billing/subscriptions': { status: 500, body: {} },
    }, { COMMANDCODE_API_KEY: 'user_test' })
    const card = (await service.refresh({ force: true })).data.accounts[0] as AccountCard
    expect(card.status).toBe('live')
    expect(card.billingCycle).toBeNull()
    expect(card.windows).toHaveLength(2)
    expect(card.note).toContain('套餐计费周期读取失败')
  })

  it('快照只读缓存：不发请求，且披露覆盖文件路径', async () => {    let calls = 0
    const service = new AccountService({
      catalog: new AccountsCatalog(makeHome({}), ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS),
      fetchImpl: async () => { calls += 1; return new Response('{}', { status: 200 }) },
    })
    const snapshot = await service.snapshot()
    expect(calls).toBe(0)
    expect(snapshot.version).toBe(1)
    expect(snapshot.configPath).toContain('accounts.json')
    expect(snapshot.accounts.length).toBeGreaterThan(0)
    expect(snapshot.accounts.every(card => card.status === 'pending' || card.status === 'unsupported')).toBe(true)
  })
})
