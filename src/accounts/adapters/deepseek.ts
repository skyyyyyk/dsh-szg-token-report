/**
 * DeepSeek 官方账户余额（`GET /user/balance`）。
 *
 * 响应字段（实测 2026-09-14，官方文档 `api-docs.deepseek.com/api/get-user-balance` 一致）：
 * `is_available` 与 `balance_infos[]`，后者每项含 `currency`、`total_balance`（充值 + 赠送）、
 * `topped_up_balance`、`granted_balance`，金额是**字符串**。多币种各占一项，不做换算合并。
 *
 * @module dsh-szg-token-report/accounts/adapters/deepseek
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, booleanOf, getJson, numberOf, stringOfValue } from '../http.ts'
import type { AccountBalance } from '../../protocol.ts'

/**
 * 解析余额响应。
 * @param body - `/user/balance` 的 JSON。
 * @returns 余额列表（一项一个币种）。
 * @throws AccountQueryError - 响应结构不符合预期。
 */
export function parseDeepseekBalance(body: unknown): AccountBalance[] {
  const record = asRecord(body)
  const infos = Array.isArray(record['balance_infos']) ? record['balance_infos'] : []
  const usable = booleanOf(record['is_available'])
  const balances: AccountBalance[] = []
  for (const item of infos) {
    const info = asRecord(item)
    const currency = stringOfValue(info['currency'])
    if (currency === null) continue
    const available = numberOf(info['total_balance'])
    balances.push({
      currency,
      available,
      toppedUp: numberOf(info['topped_up_balance']),
      granted: numberOf(info['granted_balance']),
      usable,
      keyLimit: null,
      keyLimitRemaining: null,
      negative: available !== null && available < 0,
    })
  }
  if (balances.length === 0) throw new AccountQueryError('malformed', '响应里没有可识别的余额字段')
  return balances
}

/** DeepSeek 官方余额适配器。 */
export const deepseekBalanceAdapter: AccountAdapter = {
  id: 'deepseek-balance',
  defaultBaseUrl: 'https://api.deepseek.com',
  allowsBaseUrlOverride: true,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const body = await getJson({
      url: `${base}/user/balance`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    return { windows: [], balances: parseDeepseekBalance(body) }
  },
}
