/**
 * Kimi / 月之暗面账户余额（`GET https://api.moonshot.cn/v1/users/me/balance`）。
 *
 * 响应字段（实测 2026-09-14，与官方文档 `platform.moonshot.cn/docs/api/balance` 一致）：
 * `code`（0 成功）、`status`、`data.available_balance`（可用 = 现金 + 代金券）、
 * `data.cash_balance`（现金，可为负表示欠费）、`data.voucher_balance`（代金券）。
 *
 * 国内站（`api.moonshot.cn`）与国际站（`api.moonshot.ai`）的 Key 互不通用，
 * 因此基址允许在 accounts.json 里按账号实际站点覆盖。
 *
 * @module dsh-szg-token-report/accounts/adapters/moonshot
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, booleanOf, getJson, numberOf } from '../http.ts'
import type { AccountBalance } from '../../protocol.ts'

/**
 * 解析余额响应。
 * @param body - `/v1/users/me/balance` 的 JSON。
 * @returns 单条 CNY 余额。
 * @throws AccountQueryError - 业务码非 0 或缺少余额字段。
 */
export function parseMoonshotBalance(body: unknown): AccountBalance[] {
  const record = asRecord(body)
  const code = numberOf(record['code'])
  if (code !== null && code !== 0) {
    throw new AccountQueryError('http', `供应商返回业务错误码 ${code}`)
  }
  const data = asRecord(record['data'])
  const available = numberOf(data['available_balance'])
  if (available === null) throw new AccountQueryError('malformed', '响应里没有可用余额字段')
  const status = booleanOf(record['status'])
  return [{
    currency: 'CNY',
    available,
    toppedUp: numberOf(data['cash_balance']),
    granted: numberOf(data['voucher_balance']),
    usable: status === null ? null : status && available > 0,
    keyLimit: null,
    keyLimitRemaining: null,
    negative: available < 0,
  }]
}

/** Kimi（月之暗面国内站）余额适配器。 */
export const moonshotBalanceAdapter: AccountAdapter = {
  id: 'moonshot-balance',
  defaultBaseUrl: 'https://api.moonshot.cn',
  allowsBaseUrlOverride: true,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const body = await getJson({
      url: `${base}/v1/users/me/balance`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    return { windows: [], balances: parseMoonshotBalance(body) }
  },
}
