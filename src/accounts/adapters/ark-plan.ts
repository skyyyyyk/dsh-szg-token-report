/**
 * 火山方舟 **Agent Plan 订阅额度**（AFP 积分）。
 *
 * 接口：`POST https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01`
 * （火山引擎 OpenAPI，**AK/SK 签名**，不接受推理密钥 `ark-...`）。
 *
 * 实测响应（2026-10-10，本机真实账号）：
 *
 * ```json
 * {"ResponseMetadata":{"Action":"GetAFPUsage","Service":"ark","Region":"cn-beijing"},
 *  "Result":{"PlanType":"medium",
 *            "AFPFiveHour":{"Quota":10000,"Used":4936.7126,"SubscribeTime":1791628517000,"ResetTime":1791646517000},
 *            "AFPWeekly":  {"Quota":35000,"Used":13189.4802,"SubscribeTime":1791129600000,"ResetTime":1791734400000},
 *            "AFPMonthly": {"Quota":100000,"Used":48805.5925,"SubscribeTime":1789053596000,"ResetTime":1791647999000},
 *            "AFPDaily":   {"Quota":50000,"Used":0,"SubscribeTime":1791561600000,"ResetTime":1791648000000}}}
 * ```
 *
 * 四个周期**同时约束**同一批请求（与 OpenCode Go 同构），因此逐条展示、绝不相加；
 * 这里比百分比类接口多一层好处——厂商直接给了 `Quota`/`Used`，于是 `usedAmount`/`totalAmount`
 * 可以如实落到卡片上（「4,936.7 / 10,000 AFP」），不必由本插件折算。
 *
 * `PlanType` 是厂商给的套餐档位名（如 `medium`），原样透出、**不在代码里写死档位额度**。
 *
 * @module dsh-szg-token-report/accounts/adapters/ark-plan
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, numberOf } from '../http.ts'
import { callVolcApi } from '../volc-api.ts'
import type { AccountWindow, AccountWindowKind } from '../../protocol.ts'

/** Agent Plan 控制面域名。 */
export const ARK_CONTROL_HOST = 'ark.cn-beijing.volcengineapi.com'
/** 控制面服务名（参与签名派生）。 */
export const ARK_SERVICE = 'ark'
/** 控制面区域。 */
export const ARK_REGION = 'cn-beijing'
/** 接口版本。 */
export const ARK_API_VERSION = '2024-01-01'

/** 周期展示名。窗口长度属套餐定义，这里只描述周期身份。 */
const WINDOW_LABELS: Record<AccountWindowKind, string> = {
  rolling: '滚动（5 小时）',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
}

/** AFP 积分单位名（厂商口径：Agent Fuel Point）。 */
const AFP_UNIT = 'AFP'

/** 响应键 → 周期身份（顺序即展示顺序：滚动 → 每日 → 每周 → 每月）。 */
const WINDOW_KEYS: Array<[string, AccountWindowKind]> = [
  ['AFPFiveHour', 'rolling'],
  ['AFPDaily', 'daily'],
  ['AFPWeekly', 'weekly'],
  ['AFPMonthly', 'monthly'],
]

/**
 * 解析一个 AFP 周期。
 * @param kind - 周期身份。
 * @param raw - 厂商给出的周期对象。
 * @param now - 判定「重置时间是否已过」的当前时间。
 * @returns 周期窗口；配额与已用量都读不到时为 null。
 */
function windowOf(kind: AccountWindowKind, raw: unknown, now: number): AccountWindow | null {
  const record = asRecord(raw)
  const quota = numberOf(record['Quota'])
  const used = numberOf(record['Used'])
  if (quota === null && used === null) return null
  const total = quota !== null && quota > 0 ? quota : null
  const usedAmount = used !== null ? used : null
  const remainingAmount = total !== null && usedAmount !== null ? total - usedAmount : null
  // 百分比由金额算出：四舍五入到整数，剩余 = 100 − 已用（两边自洽，不出现「已用 49% 剩余 52%」）。
  const percentUsed = total !== null && usedAmount !== null
    ? Math.max(0, Math.min(100, Math.round((usedAmount / total) * 100)))
    : null
  const resetsAt = numberOf(record['ResetTime'])
  const exhausted = remainingAmount !== null && remainingAmount <= 0
  return {
    kind,
    label: WINDOW_LABELS[kind],
    percentUsed,
    percentRemaining: percentUsed === null ? null : 100 - percentUsed,
    usedAmount,
    totalAmount: total,
    remainingAmount,
    unit: AFP_UNIT,
    resetsAt,
    resetInSec: null,
    // 起点：厂商只下发 ResetTime，没有周期起点；滚动/每日/每周由展示层按固定窗口长倒推，
    // 每月只能近似推算（见 format.ts 的 deriveWindowStart）。
    startsAt: null,
    startsAtApproximate: false,
    status: exhausted ? 'rate-limited' : 'ok',
    // 重置时间已过但供应商还没给出新数据：如实标注，不自行恢复成满额。
    awaitingUpdate: resetsAt !== null && resetsAt <= now,
  }
}

/**
 * 解析 AFP 用量响应。
 * @param result - `GetAFPUsage` 的 `Result` 对象。
 * @param now - 当前时间（epoch 毫秒）。
 * @returns 周期窗口列表（至少一项）。
 * @throws AccountQueryError - 一个周期都认不出（接口已改版）。
 */
export function parseArkAfpUsage(result: unknown, now = Date.now()): AccountWindow[] {
  const record = asRecord(result)
  const windows: AccountWindow[] = []
  for (const [key, kind] of WINDOW_KEYS) {
    const window = windowOf(kind, record[key], now)
    if (window !== null) windows.push(window)
  }
  if (windows.length === 0) {
    throw new AccountQueryError('malformed', '响应里没有可识别的 AFP 周期（控制面接口可能已变更）')
  }
  return windows
}

/**
 * 取套餐档位名（仅用于卡片说明）。
 * @param result - `GetAFPUsage` 的 `Result` 对象。
 * @returns 档位名；未提供时为 null。
 */
export function planTypeOf(result: unknown): string | null {
  const value = asRecord(result)['PlanType']
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/** 火山方舟 Agent Plan 订阅额度适配器。 */
export const arkAfpUsageAdapter: AccountAdapter = {
  id: 'ark-afp-usage',
  defaultBaseUrl: `https://${ARK_CONTROL_HOST}`,
  // 签名把 host 算进了 SignedHeaders：把地址改到别处必然验签失败，故不允许覆盖。
  allowsBaseUrlOverride: false,
  async query(ctx) {
    if (ctx.secret === undefined) {
      throw new AccountQueryError('auth', '该账户需要 Access Key ID 与 Secret Access Key 两个凭据')
    }
    const result = await callVolcApi({
      host: ARK_CONTROL_HOST,
      service: ARK_SERVICE,
      region: ARK_REGION,
      action: 'GetAFPUsage',
      version: ARK_API_VERSION,
      accessKey: ctx.credential,
      secretKey: ctx.secret,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    const plan = planTypeOf(result)
    return {
      windows: parseArkAfpUsage(result),
      balances: [],
      ...plan === null ? {} : { note: `套餐档位：${plan}。四个周期由同一批请求共同消耗，不能相加；AFP 是方舟套餐的积分单位，不是金额。` },
    }
  },
}
