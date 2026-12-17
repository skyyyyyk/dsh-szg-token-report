/**
 * 账户查询的取数封装：固定超时、响应大小上限、失败分类、错误脱敏。
 *
 * 三条硬约束：
 *  1. 请求地址由适配器常量给出，请求方（浏览器）**不能**指定 URL——只传账户 id；
 *  2. 上游响应体**绝不**进入错误消息、日志或协议，只做解析，失败时给出分类与中文说明；
 *  3. 任何失败都必须在超时内结束，绝不留下悬挂的请求。
 *
 * @module dsh-szg-token-report/accounts/http
 */

import { AccountQueryError } from './types.ts'

/** 响应体读取上限（字节）：额度接口的响应都在 KB 级，超过即视为异常。 */
const MAX_BODY_BYTES = 256 * 1024

/** 一次 JSON 请求的参数（GET 与签名 POST 共用一套超时/限额/分类语义）。 */
export interface JsonRequestOptions {
  /** 完整地址（含协议与路径）。 */
  url: string
  /** HTTP 方法；缺省 `GET`。 */
  method?: 'GET' | 'POST'
  /**
   * 请求体。
   *
   * 对**签名请求**（火山引擎等）必须是最终发送的字节：签名算的就是它，
   * 中途重新序列化会让本地签名与线上校验对不上（400 SignatureDoesNotMatch）。
   */
  body?: string
  /**
   * 凭据值；作为 `Authorization: Bearer` 发送。
   *
   * 与签名类请求互斥：后者的 `authorization` 由签名结果给出（走 `headers`），
   * 此时不要填 `credential`，否则会把 Bearer 覆盖掉签名字段。
   */
  credential?: string
  /** 超时（毫秒）。 */
  timeoutMs: number
  /** 额外请求头（适配器常量，不接受外部输入）；同名键覆盖 `authorization` 与 `accept`。 */
  headers?: Record<string, string>
  /**
   * 失败分类钩子：适配器可读**响应文本**判断语义（如 403 是「没有该订阅」还是「无查询权限」），
   * 但只能返回固定文案的 {@link AccountQueryError}——响应体不得进入消息。
   * @param status - HTTP 状态码。
   * @param body - 响应文本（仅供分类，调用后即丢弃）。
   * @returns 自定义分类；返回 undefined 时用默认映射。
   */
  classifyFailure?: (status: number, body: string) => AccountQueryError | undefined
  /** 取数实现（测试注入用）。 */
  fetchImpl?: typeof fetch
}

/** 一次 JSON GET 的参数。 */
export interface JsonGetOptions {
  /** 完整地址（含协议与路径）。 */
  url: string
  /** 凭据值；作为 `Authorization: Bearer` 发送。 */
  credential: string
  /** 超时（毫秒）。 */
  timeoutMs: number
  /** 额外请求头（适配器常量，不接受外部输入）。 */
  headers?: Record<string, string>
  /**
   * 失败分类钩子：适配器可读**响应文本**判断语义（如 403 是「没有该订阅」还是「无查询权限」），
   * 但只能返回固定文案的 {@link AccountQueryError}——响应体不得进入消息。
   * @param status - HTTP 状态码。
   * @param body - 响应文本（仅供分类，调用后即丢弃）。
   * @returns 自定义分类；返回 undefined 时用默认映射。
   */
  classifyFailure?: (status: number, body: string) => AccountQueryError | undefined
  /** 取数实现（测试注入用）。 */
  fetchImpl?: typeof fetch
}

/**
 * 把 HTTP 状态映射成失败分类。
 * @param status - HTTP 状态码。
 * @returns 失败分类与中文说明。
 */
function failureForStatus(status: number): AccountQueryError {
  if (status === 401) return new AccountQueryError('auth', '凭据无效或已过期（HTTP 401）', status)
  if (status === 403) return new AccountQueryError('forbidden', '当前凭据没有查询权限（HTTP 403）', status)
  if (status === 429) return new AccountQueryError('throttled', '被供应商限流（HTTP 429），请稍后刷新', status)
  if (status >= 500) return new AccountQueryError('http', `供应商接口暂时不可用（HTTP ${status}）`, status)
  return new AccountQueryError('http', `查询失败（HTTP ${status}）`, status)
}

/**
 * 取一个 JSON 文档（GET / 签名 POST 共用）。
 * @param options - 地址、方法、请求体、请求头、超时与可选注入。
 * @returns 解析后的 JSON 值。
 * @throws AccountQueryError - 所有失败形态（含超时、非 JSON、超大响应）。
 */
export async function requestJson(options: JsonRequestOptions): Promise<unknown> {
  const doFetch = options.fetchImpl ?? fetch
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...options.credential === undefined ? {} : { authorization: `Bearer ${options.credential}` },
    ...options.headers ?? {},
  }
  let response: Response
  try {
    response = await doFetch(options.url, {
      method: options.method ?? 'GET',
      headers,
      ...options.body === undefined ? {} : { body: options.body },
      signal: AbortSignal.timeout(options.timeoutMs),
    })
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AccountQueryError('timeout', `查询超时（${options.timeoutMs}ms）`)
    }
    throw new AccountQueryError('network', '网络请求失败，请检查网络或代理设置')
  }
  if (!response.ok) {
    if (options.classifyFailure !== undefined) {
      let body = ''
      try {
        body = await response.text()
      } catch {
        // 读不出响应体不影响分类：退回默认映射。
      }
      const classified = body.length > 0 ? options.classifyFailure(response.status, body.slice(0, MAX_BODY_BYTES)) : undefined
      if (classified !== undefined) throw classified
    }
    throw failureForStatus(response.status)
  }

  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new AccountQueryError('malformed', '响应体过大，已放弃解析')
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new AccountQueryError('network', '读取响应失败')
  }
  if (text.length > MAX_BODY_BYTES) throw new AccountQueryError('malformed', '响应体过大，已放弃解析')
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new AccountQueryError('malformed', '响应不是合法 JSON（供应商接口可能已变更）')
  }
}

/**
 * 取一个 JSON 文档（Bearer GET 的语法糖）。
 * @param options - 地址、凭据、超时与可选注入。
 * @returns 解析后的 JSON 值。
 * @throws AccountQueryError - 所有失败形态（含超时、非 JSON、超大响应）。
 */
export async function getJson(options: JsonGetOptions): Promise<unknown> {
  return requestJson({
    url: options.url,
    method: 'GET',
    credential: options.credential,
    timeoutMs: options.timeoutMs,
    ...options.headers === undefined ? {} : { headers: options.headers },
    ...options.classifyFailure === undefined ? {} : { classifyFailure: options.classifyFailure },
    ...options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl },
  })
}

/** 一次「探针」POST 的参数（不抛错，返回原始状态码与响应文本供模式匹配）。 */
export interface JsonProbeOptions {
  /** 完整地址（含协议与路径）。 */
  url: string
  /** 凭据值；作为 `Authorization: Bearer` 发送。 */
  credential: string
  /** 请求体（JSON 文本）。 */
  body: string
  /** 超时（毫秒）。 */
  timeoutMs: number
  /** 取数实现（测试注入用）。 */
  fetchImpl?: typeof fetch
}

/** 探针结果：**原始状态码与截断后的响应文本**。 */
export interface JsonProbeResult {
  /**
   * HTTP 状态码。
   *
   * `0` 表示**根本没拿到响应**（网络失败或超时）——调用方必须把它当作「本轮没有结论」，
   * 不能当成 `exhausted: false`（把「问不到」说成「额度没问题」是这类探针最常见的假阴性）。
   */
  status: number
  /** 响应文本（已截断到上限；只在宿主内存里做关键词匹配，绝不进错误消息或界面）。 */
  body: string
}

/**
 * 发一个**允许失败**的 POST 并原样返回状态码与响应文本。
 *
 * 与 {@link requestJson} 的分工：那个是「成功或抛分类错误」的取数语义，**响应体不进消息**；
 * 这个专供**探针**——有些语义只写在响应体里（例如额度耗尽时的 `insufficient credits`），
 * 而探针恰恰要靠它判定。三条纪律照旧：地址由适配器常量给出、响应体只在内存里做匹配、
 * 任何失败都不抛给调用方（探针失败等于「没结论」，不该让整张卡变查询失败）。
 * @param options - 地址、凭据、请求体、超时与可选注入。
 * @returns 状态码与截断后的响应文本；网络失败/超时时状态码为 0。
 */
export async function probeJson(options: JsonProbeOptions): Promise<JsonProbeResult> {
  const doFetch = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await doFetch(options.url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${options.credential}` },
      body: options.body,
      signal: AbortSignal.timeout(options.timeoutMs),
    })
  } catch {
    return { status: 0, body: '' }
  }
  let text = ''
  try {
    text = await response.text()
  } catch {
    // 读不出响应体时仍保留状态码：200 已足以证明「能调用」。
  }
  return { status: response.status, body: text.slice(0, MAX_BODY_BYTES) }
}

/**
 * 把 JSON 值收窄成对象。
 * @param value - 任意 JSON 值。
 * @returns 对象视图；非对象返回空对象。
 */
export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/**
 * 读一个数值字段：接受 number 与数字字符串（供应商常把金额写成字符串）。
 * @param value - 原始值。
 * @returns 有限数或 null。
 */
export function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 读一个布尔字段。
 * @param value - 原始值。
 * @returns 布尔值或 null。
 */
export function booleanOf(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

/**
 * 读一个字符串字段。
 * @param value - 原始值。
 * @returns 去空白后的字符串或 null。
 */
export function stringOfValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length > 0 ? text : null
}

/**
 * 把百分比夹到 0~100 的整数。
 * @param value - 原始百分比。
 * @returns 夹取后的整数或 null。
 */
export function percentOf(value: unknown): number | null {
  const num = numberOf(value)
  if (num === null) return null
  return Math.max(0, Math.min(100, Math.floor(num)))
}

/**
 * 解析 ISO 时间戳为 epoch 毫秒。
 * @param value - ISO 8601 字符串。
 * @returns 毫秒时间戳；无法解析时为 null。
 */
export function timeOf(value: unknown): number | null {
  const text = stringOfValue(value)
  if (text === null) return null
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : null
}
