/**
 * 火山引擎 OpenAPI 的调用封装：签名 → 发送 → 解包 → 失败分类。
 *
 * 与 [volc-sign.ts](./volc-sign.ts) 的分工：那里只算签名，这里负责把它变成一次真实调用，
 * 并把火山引擎特有的错误信封（`ResponseMetadata.Error`）翻成可直接展示的中文分类。
 *
 * 三条纪律：
 *  - **响应体不进入错误消息**：只取厂商的错误码（如 `MissingParameter.Filter`），
 *    它由厂商定义、不含任何账号数据，且能定位「是不是参数改版了」；
 *  - **HTTP 200 也可能是失败**：控制面把部分错误放在 `ResponseMetadata.Error` 里，
 *    只看状态码会把失败读成「成功但无数据」；
 *  - **`Result` 缺失即结构不符**：不拿空对象继续往下算，避免把「读不到」显示成 0。
 *
 * @module dsh-szg-token-report/accounts/volc-api
 */

import type { AccountFailureKind } from './types.ts'
import { AccountQueryError } from './types.ts'
import { asRecord, requestJson, stringOfValue } from './http.ts'
import { signVolcRequest } from './volc-sign.ts'

/** 一次控制面调用的输入。 */
export interface VolcCallOptions {
  /** 控制面域名。 */
  host: string
  /** 服务名（参与派生密钥）。 */
  service: string
  /** 区域。 */
  region: string
  /** 动作名。 */
  action: string
  /** 接口版本。 */
  version: string
  /** 请求参数（会被序列化成请求体；缺省 `{}`）。 */
  params?: Record<string, unknown>
  /** Access Key ID。 */
  accessKey: string
  /** Secret Access Key。 */
  secretKey: string
  /** 超时（毫秒）。 */
  timeoutMs: number
  /** 取数实现（测试注入用）。 */
  fetchImpl?: typeof fetch
  /** 当前时间（测试注入用）。 */
  now?: Date
}

/**
 * 调用一次火山引擎 OpenAPI 并返回 `Result`。
 * @param options - 域名、服务、动作与凭据。
 * @returns `Result` 对象（保证是对象；`Result` 缺失时抛错）。
 * @throws AccountQueryError - 签名后仍失败、或以错误信封返回的业务失败。
 */
export async function callVolcApi(options: VolcCallOptions): Promise<Record<string, unknown>> {
  const signed = signVolcRequest({
    host: options.host,
    service: options.service,
    region: options.region,
    action: options.action,
    version: options.version,
    // 键序固定：签名算的就是这几个字节，不能依赖对象的插入顺序随调用方变化。
    body: JSON.stringify(options.params ?? {}),
    accessKey: options.accessKey,
    secretKey: options.secretKey,
    ...options.now === undefined ? {} : { now: options.now },
  })
  const body = await requestJson({
    url: signed.url,
    method: 'POST',
    body: signed.body,
    headers: signed.headers,
    timeoutMs: options.timeoutMs,
    ...options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl },
    classifyFailure: (status, text) => classify(status, text, options.action),
  })
  const record = asRecord(body)
  const metadata = asRecord(record['ResponseMetadata'])
  const error = asRecord(metadata['Error'])
  const code = stringOfValue(error['Code'])
  if (Object.keys(error).length > 0) {
    throw new AccountQueryError(errorKind(code), describe(code, options.action))
  }
  if (!Object.hasOwn(record, 'Result')) {
    throw new AccountQueryError('malformed', `${options.action} 的响应里没有 Result（控制面接口可能已变更）`)
  }
  return asRecord(record['Result'])
}

/**
 * 把厂商错误码翻成失败分类。
 * @param code - 厂商错误码。
 * @returns 分类。
 */
function errorKind(code: string | null): AccountFailureKind {
  if (code === null) return 'http'
  if (code.includes('Signature') || code.includes('Credential') || code.includes('Auth')) return 'auth'
  if (code.includes('Forbidden') || code.includes('Denied') || code.includes('Permission')) return 'forbidden'
  if (code.includes('Throttl') || code.includes('Limit')) return 'throttled'
  if (code.includes('InvalidAction') || code.includes('MissingParameter')) return 'malformed'
  return 'http'
}

/**
 * 生成可展示的失败文案。
 * @param code - 厂商错误码。
 * @param action - 动作名。
 * @returns 中文文案（只带厂商错误码，不带响应体）。
 */
function describe(code: string | null, action: string): string {
  if (code === null) return `${action} 被控制面拒绝`
  if (code.includes('Signature') || code.includes('Credential')) {
    return `签名校验未通过（${code}）：请核对 Access Key ID / Secret Access Key`
  }
  if (code.includes('Permission') || code.includes('Denied')) {
    return `当前 Access Key 没有查询权限（${code}）`
  }
  return `${action} 被控制面拒绝（${code}）`
}

/**
 * HTTP 层失败分类（走签名但被网关拦下时的兜底）。
 * @param status - HTTP 状态码。
 * @param text - 响应文本（只用于取错误码）。
 * @param action - 动作名。
 * @returns 分类结果；不认得时 undefined（用默认映射）。
 */
function classify(status: number, text: string, action: string): AccountQueryError | undefined {
  if (status === 401 || status === 403) {
    return new AccountQueryError('auth', `调用 ${action} 的凭据被拒绝（HTTP ${status}）：请核对 Access Key ID / Secret Access Key`, status)
  }
  if (status === 429) return new AccountQueryError('throttled', `控制面限流（HTTP 429），请稍后刷新`, status)
  // 参数/动作变更会以 400 返回，此处只带状态码，不把上游正文带出去。
  if (status === 400 && text.includes('MissingParameter')) {
    return new AccountQueryError('malformed', `${action} 的参数已变更（HTTP 400），控制面接口可能已升级`, status)
  }
  return undefined
}
