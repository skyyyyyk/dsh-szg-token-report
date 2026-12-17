/**
 * 火山引擎**账户余额**（`POST https://billing.volcengineapi.com/?Action=QueryBalanceAcct&Version=2022-01-01`）。
 *
 * 为什么用费用中心而不是方舟接口：火山方舟的「API 模式（按量）」不是独立钱包，
 * 它扣的是**火山引擎账号**的现金余额（与其它火山产品共用一个余额池）。
 * 方舟自己的控制面只提供套餐用量（见 [ark-plan.ts](./ark-plan.ts)），没有余额动作。
 *
 * 实测响应：
 *
 * ```json
 * {"Result":{"AccountID":1000000001,"ArrearsBalance":"0","AvailableBalance":"23.16",
 *            "CashBalance":"23.16","CreditLimit":"0","Currency":"CNY","FreezeAmount":"0"}}
 * ```
 *
 * 金额一律是**字符串**（与 DeepSeek 同款坑），必须过 `numberOf` 再算；
 * 口径必须写清：这是**火山引擎账号**的余额，不是「方舟专用余额」——
 * 同账号下其它火山产品也扣它，所以它不能与方舟套餐额度相加。
 *
 * @module dsh-szg-token-report/accounts/adapters/volc-billing
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, numberOf, stringOfValue } from '../http.ts'
import { callVolcApi } from '../volc-api.ts'
import type { AccountBalance } from '../../protocol.ts'

/** 费用中心域名。 */
export const BILLING_HOST = 'billing.volcengineapi.com'
/** 服务名（注意不是 `volc` / `finance`：实测只有 `billing` 存在）。 */
export const BILLING_SERVICE = 'billing'
/** 区域。 */
export const BILLING_REGION = 'cn-beijing'
/** 接口版本。 */
export const BILLING_API_VERSION = '2022-01-01'

/**
 * 解析账户余额响应。
 * @param result - `QueryBalanceAcct` 的 `Result` 对象。
 * @returns 余额列表（币种由响应给出，缺省 CNY）与可选的补充说明。
 * @throws AccountQueryError - 连可用余额都读不到（接口已改版）。
 */
export function parseVolcBalance(result: unknown): { balances: AccountBalance[]; note: string | null } {
  const record = asRecord(result)
  const available = numberOf(record['AvailableBalance'])
  if (available === null) throw new AccountQueryError('malformed', '响应里没有可用余额字段（费用中心接口可能已变更）')
  const currency = stringOfValue(record['Currency']) ?? 'CNY'
  const arrears = numberOf(record['ArrearsBalance'])
  const credit = numberOf(record['CreditLimit'])
  const frozen = numberOf(record['FreezeAmount'])

  const extra: string[] = []
  if (credit !== null && credit > 0) extra.push(`信用额度 ${credit} ${currency}`)
  if (frozen !== null && frozen > 0) extra.push(`冻结 ${frozen} ${currency}`)
  if (arrears !== null && arrears > 0) extra.push(`欠费 ${arrears} ${currency}`)

  return {
    balances: [{
      currency,
      available,
      // 现金余额 = 账户里真正充进去的钱；火山不设「赠送余额」字段，故不猜一个出来。
      toppedUp: numberOf(record['CashBalance']),
      granted: null,
      usable: available > 0,
      keyLimit: null,
      keyLimitRemaining: null,
      negative: available < 0 || (arrears !== null && arrears > 0),
    }],
    note: extra.length === 0
      ? null
      : `${extra.join(' / ')}。这是「火山引擎账号」的余额，方舟按量调用从它扣费，同账号下其它火山产品也共用它——不能与方舟套餐（AFP）额度相加。`,
  }
}

/** 火山引擎（方舟按量）账户余额适配器。 */
export const volcBillingBalanceAdapter: AccountAdapter = {
  id: 'volc-billing-balance',
  defaultBaseUrl: `https://${BILLING_HOST}`,
  // 签名把 host 算进了 SignedHeaders：改地址必然验签失败，故不允许覆盖。
  allowsBaseUrlOverride: false,
  async query(ctx) {
    if (ctx.secret === undefined) {
      throw new AccountQueryError('auth', '该账户需要 Access Key ID 与 Secret Access Key 两个凭据')
    }
    const result = await callVolcApi({
      host: BILLING_HOST,
      service: BILLING_SERVICE,
      region: BILLING_REGION,
      action: 'QueryBalanceAcct',
      version: BILLING_API_VERSION,
      accessKey: ctx.credential,
      secretKey: ctx.secret,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    const parsed = parseVolcBalance(result)
    return {
      windows: [],
      balances: parsed.balances,
      ...parsed.note === null ? {} : { note: parsed.note },
    }
  },
}
