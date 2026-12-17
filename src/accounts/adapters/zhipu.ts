/**
 * 智谱（BigModel / GLM）账户余额
 * （`GET https://open.bigmodel.cn/api/biz/account/query-customer-account-report`）。
 *
 * 实测响应（2026-10-10，本机真实账号）：
 *
 * ```json
 * {"code":200,"msg":"操作成功",
 *  "data":{"balance":150.724800845,"rechargeAmount":400.0,"giveAmount":0.0,
 *          "totalSpendAmount":249.275199155,"availableBalance":150.724800845,
 *          "frozenBalance":0E-9,"creditStatus":"NOT_OPEN",...},"success":true}
 * ```
 *
 * ★这个端点有两个坑，必须都处理：
 *
 *  1. **HTTP 200 ≠ 成功**。`/api/biz/*` 网关会剥掉前缀再路由，未知子路径照样返回
 *     **HTTP 200**，只在 body 里给 `{"code":404,"msg":"接口不存在: ..."}`。
 *     只看状态码就会把「接口不存在」读成「余额 0」——所以必须校验 body 的 `code`。
 *  2. **端点未见于官方文档**。`docs.bigmodel.cn` 的费用 FAQ 里查不到任何余额接口，
 *     这是控制台内部端点（由第三方客户端实现佐证）。因此对结构漂移要留出清晰报错，
 *     不要把「读不到」伪装成 0。
 *
 * 余额口径：`availableBalance`（回退 `balance`）= 可用现金余额；`rechargeAmount` 是
 * 累计充值、`giveAmount` 是累计赠送——**这两个是历史累计，不是当前剩余**，
 * 只能作为「充值/赠送」分项展示，绝不能与可用余额相加。
 *
 * 资源包（`/api/biz/tokenAccounts/list/my`）实测 11 个全部 `EXPIRED`：资源包是
 * 会过期的独立计量，未过期时才值得展示，因此本适配器不拉它——避免为通常为空的
 * 数据多打一次请求；需要时可另加适配器。
 *
 * @module dsh-szg-token-report/accounts/adapters/zhipu
 */

import { AccountQueryError, type AccountAdapter } from '../types.ts'
import { asRecord, getJson, numberOf, stringOfValue } from '../http.ts'
import type { AccountBalance } from '../../protocol.ts'

/** 余额接口所在站点。 */
export const ZHIPU_BASE = 'https://open.bigmodel.cn'
/** 余额接口路径。 */
export const ZHIPU_BALANCE_PATH = '/api/biz/account/query-customer-account-report'

/** 币种：智谱按人民币计价。 */
const CURRENCY = 'CNY'

/**
 * 解析余额响应。
 * @param body - 接口返回的 JSON。
 * @returns 余额列表与补充说明。
 * @throws AccountQueryError - body 层报错（网关 404 / 业务失败）或余额字段缺失。
 */
export function parseZhipuBalance(body: unknown): { balances: AccountBalance[]; note: string | null } {
  const record = asRecord(body)
  const code = numberOf(record['code'])
  // 网关把「接口不存在」也包成 HTTP 200：必须读 body 的 code，否则会静默显示成 0。
  if (code !== null && code !== 200) {
    const message = stringOfValue(record['msg']) ?? `业务码 ${code}`
    throw new AccountQueryError(
      code === 404 ? 'malformed' : 'http',
      code === 404
        ? `智谱余额接口不存在（${message}），控制面可能已改版`
        : `智谱余额查询失败：${message}`,
    )
  }
  const data = asRecord(record['data'])
  const available = numberOf(data['availableBalance']) ?? numberOf(data['balance'])
  if (available === null) {
    throw new AccountQueryError('malformed', '响应里没有可用余额字段（接口可能已变更）')
  }
  const recharge = numberOf(data['rechargeAmount'])
  const give = numberOf(data['giveAmount'])
  const spent = numberOf(data['totalSpendAmount'])
  const frozen = numberOf(data['frozenBalance'])
  const creditStatus = stringOfValue(data['creditStatus'])

  // 充值/赠送/消费都是**历史累计值**，不是余额的两个半边：
  // 放进 `toppedUp`/`granted` 会让界面显示成「充值 400 / 赠送 0」，
  // 读起来像是账户里有 400 元——而实际可用只有 150.72。故一律只进说明文字。
  const history: string[] = []
  if (recharge !== null) history.push(`累计充值 ${recharge}`)
  if (give !== null && give > 0) history.push(`累计赠送 ${give}`)
  if (spent !== null) history.push(`累计消费 ${spent}`)

  const extras: string[] = []
  if (frozen !== null && frozen > 0) extras.push(`冻结 ${frozen} ${CURRENCY}`)
  if (creditStatus !== null && creditStatus !== 'OPEN') extras.push('未开通信用额度')

  const notes: string[] = []
  if (extras.length > 0) notes.push(`${extras.join(' · ')}。`)
  if (history.length > 0) notes.push(`${history.join(' · ')} ${CURRENCY}——这几项是历史累计值，不是当前余额。`)

  return {
    balances: [{
      currency: CURRENCY,
      available,
      // 供应商只给了「累计」口径，没有当前的两个半边：如实留空，不拿历史数字冒充余额。
      toppedUp: null,
      granted: null,
      usable: null,
      keyLimit: null,
      keyLimitRemaining: null,
      negative: available < 0,
    }],
    note: notes.length === 0 ? null : notes.join(''),
  }
}

/** 智谱余额适配器。 */
export const zhipuBalanceAdapter: AccountAdapter = {
  id: 'zhipu-balance',
  defaultBaseUrl: ZHIPU_BASE,
  allowsBaseUrlOverride: true,
  async query(ctx) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const body = await getJson({
      url: `${base}${ZHIPU_BALANCE_PATH}`,
      credential: ctx.credential,
      timeoutMs: ctx.timeoutMs,
      ...ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl },
    })
    const parsed = parseZhipuBalance(body)
    return {
      windows: [],
      balances: parsed.balances,
      ...parsed.note === null ? {} : { note: parsed.note },
    }
  },
}
