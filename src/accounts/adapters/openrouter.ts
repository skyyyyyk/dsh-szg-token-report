/**
 * OpenRouter 账户余额（`GET /api/v1/credits`，辅以 `GET /api/v1/key`）。
 *
 * 两个接口回答两个不同的问题，不能混为一谈：
 *  - `/credits`（实测 2026-09-14 返回 `{data:{total_credits,total_usage}}`）：**账户**总额与累计消耗，
 *    余额 = 总充值 − 累计消耗；官方文档要求 Management/Provisioning Key，实测普通 Key 亦可读，
 *    因此 403 时明确提示需要管理密钥，而不是笼统报「无权限」。
 *  - `/key`：**该 Key** 的限额与已用量（`limit` / `limit_remaining` / `usage`）。Key 限额不等于账户余额，
 *    故字段分列展示；`limit` 为 null 表示未设限额，此时不显示任何 Key 限额。
 *
 * @module dsh-szg-token-report/accounts/adapters/openrouter
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, booleanOf, getJson, numberOf, stringOfValue } from '../http.ts'
import type { AccountBalance } from '../../protocol.ts'

/** Key 级限额信息（可选展示项）。 */
export interface OpenRouterKeyInfo {
  /** Key 自身限额；null = 未设置。 */
  limit: number | null
  /** Key 剩余限额；null = 未设置。 */
  limitRemaining: number | null
  /** 是否为管理/签发密钥。 */
  management: boolean
}

/**
 * 解析账户余额响应。
 * @param body - `/api/v1/credits` 的 JSON。
 * @returns 单条 USD 余额（`available` 为剩余额度）。
 * @throws AccountQueryError - 缺少 `total_credits` 字段。
 */
export function parseOpenRouterCredits(body: unknown): AccountBalance[] {
  const data = asRecord(asRecord(body)['data'])
  const total = numberOf(data['total_credits'])
  if (total === null) throw new AccountQueryError('malformed', '响应里没有总额度字段（需要 Management Key？）')
  const used = numberOf(data['total_usage']) ?? 0
  const available = total - used
  return [{
    currency: 'USD',
    available,
    toppedUp: total,
    granted: null,
    usable: null,
    keyLimit: null,
    keyLimitRemaining: null,
    negative: available < 0,
  }]
}

/**
 * 解析 Key 限额响应。
 * @param body - `/api/v1/key` 的 JSON。
 * @returns Key 限额信息；结构不符时为 null。
 */
export function parseOpenRouterKey(body: unknown): OpenRouterKeyInfo | null {
  const data = asRecord(asRecord(body)['data'])
  const limit = numberOf(data['limit'])
  const remaining = numberOf(data['limit_remaining'])
  const management = booleanOf(data['is_management_key']) ?? booleanOf(data['is_provisioning_key']) ?? false
  if (limit === null && remaining === null && stringOfValue(data['label']) === null) return null
  return { limit, limitRemaining: remaining, management }
}

/** OpenRouter 余额适配器。 */
export const openrouterCreditsAdapter: AccountAdapter = {
  id: 'openrouter-credits',
  defaultBaseUrl: 'https://openrouter.ai',
  allowsBaseUrlOverride: true,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const fetchImpl = ctx.fetchImpl
    const call = (path: string): Promise<unknown> => getJson({
      url: `${base}${path}`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      ...fetchImpl === undefined ? {} : { fetchImpl },
    })

    let balances: AccountBalance[]
    try {
      balances = parseOpenRouterCredits(await call('/api/v1/credits'))
    } catch (error) {
      // 账户接口不可用时退一步只展示 Key 级信息：**不伪造账户余额**，
      // 而是明确说明「账户余额需要管理密钥，这里只是该 Key 的限额」。
      if (!(error instanceof AccountQueryError) || (error.kind !== 'forbidden' && error.kind !== 'auth')) throw error
      let key: OpenRouterKeyInfo | null = null
      try {
        key = parseOpenRouterKey(await call('/api/v1/key'))
      } catch {
        throw error
      }
      if (key === null) throw error
      return {
        windows: [],
        balances: [{
          currency: 'USD',
          available: null,
          toppedUp: null,
          granted: null,
          usable: null,
          keyLimit: key.limit,
          keyLimitRemaining: key.limitRemaining,
          negative: false,
        }],
        note: '账户余额需要 Management/Provisioning Key；下面显示的是该 Key 的限额，不是账户余额。',
      }
    }

    // Key 级限额是锦上添花：拿不到就不显示，不能因为它失败而让整张卡片失败。
    let note: string | undefined
    try {
      const key = parseOpenRouterKey(await call('/api/v1/key'))
      if (key !== null && key.limit !== null) {
        balances[0] = { ...balances[0] as AccountBalance, keyLimit: key.limit, keyLimitRemaining: key.limitRemaining }
      }
    } catch {
      note = undefined
    }
    return { windows: [], balances, ...note === undefined ? {} : { note } }
  },
}
