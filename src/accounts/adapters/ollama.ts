/**
 * Ollama 云账户（`GET https://ollama.com/api/balance`）。
 *
 * 官方文档：<https://docs.ollama.com/api/balance>（端点清单里的 `GET /api/balance`）。
 * 实测响应（2026-10-10，本机真实 Pro 订阅账号）：
 *
 * ```json
 * {"included":{"balance_usd":0.96573,"allowance_usd":60,
 *              "period":{"from":"2026-09-16T14:35:30Z","until":"2026-10-16T14:35:30Z"}},
 *  "purchased":{"balance_usd":0}}
 * ```
 *
 * 两个钱包**口径不同、都是 USD**，因此既不合并成一个数字，也不做汇率折算：
 *  - `included`：Pro 订阅每期附带的额度（`allowance_usd` 总额 − `balance_usd` 剩余 = 本期已用），
 *    期末失效 → 落成**周期窗口**（「每月」），看得见「本期用掉多少」；
 *  - `purchased`：额外充值买来的额度，不随周期失效 → 落成**充值余额**。
 *
 * 卡片的「可用余额」是两者之和（都是能直接抵扣调用的钱），分项同时给出，
 * 因此「订阅额度快用完了」和「还有充值余额」不会被混成一个数读不出来。
 *
 * @module dsh-szg-token-report/accounts/adapters/ollama
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, getJson, numberOf, stringOfValue, timeOf } from '../http.ts'
import type { AccountBalance, AccountWindow } from '../../protocol.ts'

/** 币种：Ollama 云按美元计价。 */
const CURRENCY = 'USD'

/** 一次余额解析的产出。 */
export interface OllamaBalanceParse {
  /** 订阅额度周期（无订阅或额度为 0 时为空）。 */
  windows: AccountWindow[]
  /** 余额（读取成功时恒为一项 USD）。 */
  balances: AccountBalance[]
}

/**
 * 解析余额响应。
 * @param body - `/api/balance` 的 JSON。
 * @param now - 当前时间（判定「重置时间是否已过」用）。
 * @returns 周期窗口与余额。
 * @throws AccountQueryError - 两个钱包都读不到（接口已改版）。
 */
export function parseOllamaBalance(body: unknown, now = Date.now()): OllamaBalanceParse {
  const record = asRecord(body)
  const included = asRecord(record['included'])
  const purchased = asRecord(record['purchased'])

  const includedBalance = numberOf(included['balance_usd'])
  const allowance = numberOf(included['allowance_usd'])
  const purchasedBalance = numberOf(purchased['balance_usd'])

  if (includedBalance === null && purchasedBalance === null) {
    throw new AccountQueryError('malformed', '响应里没有可识别的额度字段（接口可能已变更）')
  }

  const windows: AccountWindow[] = []
  // 只有拿得到「总额」才画进度：只给剩余额就如实只显示余额，不自己编一个分母。
  if (allowance !== null && allowance > 0 && includedBalance !== null) {
    const used = Math.max(0, allowance - includedBalance)
    const percentUsed = Math.max(0, Math.min(100, Math.round((used / allowance) * 100)))
    const period = asRecord(included['period'])
    const resetsAt = timeOf(period['until'])
    windows.push({
      kind: 'monthly',
      label: '每月额度',
      percentUsed,
      percentRemaining: 100 - percentUsed,
      usedAmount: used,
      totalAmount: allowance,
      remainingAmount: includedBalance,
      unit: CURRENCY,
      resetsAt,
      resetInSec: null,
      // 起点：接口只给 `period.until`（期末）；月度窗口的起点由展示层近似推算（标「约」）。
      startsAt: null,
      startsAtApproximate: false,
      status: includedBalance <= 0 ? 'rate-limited' : 'ok',
      awaitingUpdate: resetsAt !== null && resetsAt <= now,
    })
  }

  const available = (includedBalance ?? 0) + (purchasedBalance ?? 0)
  const balances: AccountBalance[] = [{
    currency: CURRENCY,
    available,
    // 充值余额 = 额外买来的额度；赠送余额 = 订阅自带额度（期末失效）。
    toppedUp: purchasedBalance,
    granted: includedBalance,
    usable: available > 0,
    keyLimit: null,
    keyLimitRemaining: null,
    negative: available < 0,
  }]
  return { windows, balances }
}

/**
 * 取周期起点（仅用于卡片说明，不参与计算）。
 * @param body - `/api/balance` 的 JSON。
 * @returns ISO 时间文本；未提供时为 null。
 */
export function periodFrom(body: unknown): string | null {
  return stringOfValue(asRecord(asRecord(asRecord(body)['included'])['period'])['from'])
}

/** Ollama 云余额适配器。 */
export const ollamaBalanceAdapter: AccountAdapter = {
  id: 'ollama-balance',
  defaultBaseUrl: 'https://ollama.com',
  allowsBaseUrlOverride: true,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const body = await getJson({
      url: `${base}/api/balance`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    const parsed = parseOllamaBalance(body)
    const from = periodFrom(body)
    return {
      windows: parsed.windows,
      balances: parsed.balances,
      note: from === null
        ? '订阅额度按周期重置，充值余额不随周期失效；故「可用余额」是两者之和，分项在下。'
        : `本期额度起于 ${from.slice(0, 10)}；订阅额度按周期重置，充值余额不随周期失效。`,
    }
  },
}
