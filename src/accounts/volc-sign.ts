/**
 * 火山引擎（Volcengine）OpenAPI 的 **HMAC-SHA256 请求签名**。
 *
 * 为什么需要它：火山方舟的**订阅用量**（Agent Plan 的 AFP 额度）与**账户余额**都只挂在
 * 火山引擎的 OpenAPI 控制面上，且不接受推理密钥（`ark-...`）——必须用账号的
 * Access Key ID / Secret Access Key 走官方签名。本文件是该签名的唯一实现，
 * 签名算法**与已验证的模型目录查询（`dsh-szg-models` 的 `ark-directory.ts`）
 * 逐字节一致**：同一套 canonical request / scope / 派生密钥，只是把 host、service
 * 与 action 参数化，从而同一份实现既能查方舟（`service=ark`）也能查费用中心（`service=billing`）。
 *
 * 两条硬约束（改这个文件前先读）：
 *  1. **签名算的就是发出去的字节**：`body` 必须原样交给 `fetch`，中途重新序列化
 *     （多加一个空格、换一种键序）都会让线上校验失败（`SignatureDoesNotMatch`）。
 *  2. **时间戳必须是 UTC**：`x-date` 用的是 UTC 的 `YYYYMMDDTHHMMSSZ`，派生密钥的第一环
 *     取的是它的**日期部分**。用本地时间会在 UTC+8 的 08:00 前后产生跨日错位。
 *
 * @module dsh-szg-token-report/accounts/volc-sign
 */

import { createHash, createHmac } from 'node:crypto'

/** 签名后的请求（地址、字节体与全部请求头）。 */
export interface VolcSignedRequest {
  /** 完整请求地址（含 `Action` 与 `Version` 查询参数）。 */
  url: string
  /** 请求体（**必须原样发送**）。 */
  body: string
  /** 请求头（已含 `authorization`）。 */
  headers: Record<string, string>
}

/** 一次签名所需的输入。 */
export interface VolcSignOptions {
  /** 控制面域名（如 `ark.cn-beijing.volcengineapi.com`）。 */
  host: string
  /** 服务名（参与派生密钥；如 `ark` / `billing`）。 */
  service: string
  /** 区域（参与派生密钥；如 `cn-beijing`）。 */
  region: string
  /** 动作名（如 `GetAFPUsage`）。 */
  action: string
  /** 接口版本（如 `2024-01-01`）。 */
  version: string
  /** 请求体字符串（无参时给 `'{}'`，不要给空串）。 */
  body: string
  /** Access Key ID。 */
  accessKey: string
  /** Secret Access Key。 */
  secretKey: string
  /** 当前时间（测试注入用）。 */
  now?: Date
}

/** 请求体与 `content-type` 固定为该值：签名覆盖了它，改动即验签失败。 */
const CONTENT_TYPE = 'application/json; charset=utf-8'

/** 参与签名的请求头（顺序即 `SignedHeaders`，不可重排）。 */
const SIGNED_HEADERS = 'host;x-date;x-content-sha256;content-type'

/**
 * SHA-256 十六进制摘要。
 * @param value - 待摘要文本。
 * @returns 小写十六进制摘要。
 */
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * HMAC-SHA256。
 * @param key - 密钥（字符串或上一轮派生出的 Buffer）。
 * @param value - 待签名文本。
 * @returns 摘要字节。
 */
function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest()
}

/**
 * 生成 UTC 时间戳（`YYYYMMDDTHHMMSSZ`）。
 * @param now - 当前时间。
 * @returns 去掉分隔符的 ISO 时间戳。
 */
export function volcTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')
}

/**
 * 给一次火山引擎 OpenAPI 调用签名。
 * @param options - 域名、服务、动作与凭据。
 * @returns 可直接发送的地址、体与请求头。
 */
export function signVolcRequest(options: VolcSignOptions): VolcSignedRequest {
  const { host, service, region, action, version, body } = options
  const timestamp = volcTimestamp(options.now ?? new Date())
  const shortDate = timestamp.slice(0, 8)
  const query = `Action=${action}&Version=${version}`
  const contentHash = sha256(body)
  const canonicalHeaders = `host:${host}\nx-date:${timestamp}\nx-content-sha256:${contentHash}\ncontent-type:${CONTENT_TYPE}\n`
  // 注意：canonicalHeaders 自带结尾换行，这里再加一个分隔换行——两处都不能少。
  const canonical = `POST\n/\n${query}\n${canonicalHeaders}\n${SIGNED_HEADERS}\n${contentHash}`
  const scope = `${shortDate}/${region}/${service}/request`
  const toSign = `HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(canonical)}`
  // 派生密钥：kDate → kRegion → kService → kRequest（逐级 HMAC，不可合并）。
  const key = hmac(hmac(hmac(hmac(options.secretKey, shortDate), region), service), 'request')
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return {
    url: `https://${host}/?${query}`,
    body,
    headers: {
      host,
      'x-date': timestamp,
      'x-content-sha256': contentHash,
      'content-type': CONTENT_TYPE,
      authorization: `HMAC-SHA256 Credential=${options.accessKey}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`,
      accept: 'application/json',
    },
  }
}
