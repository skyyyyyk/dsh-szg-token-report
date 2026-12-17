/**
 * Grok（X 订阅）共享周额度适配器。
 *
 * 数据面与 grok-login 登录插件的设置页同源：
 *  - `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits`（Grok Build CLI 计费面）；
 *  - 有些账号的 REST 响应只有周期、没有 `creditUsagePercent`（proto3 省略 0）。
 *    此时用 grok.com 的 gRPC-web `GetGrokCreditsConfig` 复核：只有完整、活动周期才按
 *    协议默认值把缺省百分比当成 0%，其余一律报 malformed，绝不伪造 0%。
 *
 * 该接入让用量报表出现「Grok（X 订阅）」卡，同时 `channels: ['xai']` 让模型管理页的
 * 「只看额度卡供应商」过滤器自动包含 xai 路由。
 *
 * @module dsh-szg-token-report/accounts/adapters/xai
 */

import { AccountQueryError, type AccountAdapter, type AccountQueryContext } from '../types.ts'
import { asRecord, numberOf, stringOfValue, timeOf } from '../http.ts'
import type { AccountWindow, AccountWindowKind } from '../../protocol.ts'

/** 官方 Grok CLI 计费代理（与 grok-login 插件同一地址）。 */
export const XAI_BILLING_BASE = 'https://cli-chat-proxy.grok.com'
/** grok.com 的 gRPC-web 额度接口：REST 缺百分比或 5xx 时复核/兜底。 */
export const XAI_GRPC_CREDITS_URL = 'https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig'
/** 与 grok-login 设置页一致的客户端版本头。 */
const XAI_CLIENT_VERSION = '1.0.70'
/** gRPC-web 空消息帧：1 字节压缩标志 0 + 4 字节大端长度 0。 */
const XAI_GRPC_EMPTY_FRAME = new Uint8Array([0, 0, 0, 0, 0])
/** 响应体大小上限（额度接口正常在 KB 级）。 */
const MAX_XAI_BODY_BYTES = 256 * 1024

/** 适配器查询需要的「额度事实」（不依赖具体 HTTP 请求）。 */
export interface XaiQuotaFacts {
  /** 已用百分比（0~100）；只有 gRPC/REST 明确给出时才有值。 */
  usedPercent?: number
  /** 周期身份；Grok 共享周额度通常是 weekly。 */
  kind?: AccountWindowKind
  /** 周期开始（epoch 毫秒）。 */
  periodStart?: number
  /** 周期结束（epoch 毫秒）。 */
  periodEnd?: number
  /** REST 返回的周期只有区间、缺用量百分比时，最终由 gRPC 复核补齐。 */
  periodOnly?: boolean
}

/** gRPC-web 复核结果。 */
export interface XaiGrpcQuota {
  usedPercent?: number
  kind?: AccountWindowKind
  periodStart?: number
  periodEnd?: number
  /** 响应没带百分比，且是完整活动周期 → 按 proto3 默认值 0%。 */
  implicitZero: boolean
}

/** 周期展示名。 */
const WINDOW_LABELS: Record<AccountWindowKind, string> = {
  rolling: '滚动（5 小时）',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
}

/** 把供应商的周期类型字符串折成 token-report 的窗口身份。 */
function kindOfPeriodType(value: unknown): AccountWindowKind | undefined {
  const type = stringOfValue(value)
  if (type === 'USAGE_PERIOD_TYPE_WEEKLY') return 'weekly'
  if (type === 'USAGE_PERIOD_TYPE_MONTHLY') return 'monthly'
  if (type === 'USAGE_PERIOD_TYPE_DAILY') return 'daily'
  return undefined
}

/** 把数值夹到合法百分比；NaN/Infinity 返回 null。 */
function normalizedPercent(value: unknown): number | null {
  const num = numberOf(value)
  if (num === null || !Number.isFinite(num)) return null
  return Math.max(0, Math.min(100, num))
}

/**
 * 解析 REST `?format=credits` 响应（新形状：creditUsagePercent + currentPeriod；
 * 旧形状：monthlyLimit.val / used.val + billingPeriodEnd）。
 *
 * @param body - REST JSON。
 * @returns 额度事实；没有任何可识别字段时 undefined。
 */
export function parseXaiBilling(body: unknown): XaiQuotaFacts | undefined {
  const record = asRecord(body)
  if (Object.keys(record).length === 0) return undefined
  const config = asRecord(record['config'])
  const period = asRecord(config['currentPeriod'])
  const periodStart = timeOf(period['start']) ?? undefined
  let periodEnd = timeOf(period['end']) ?? undefined
  let kind = kindOfPeriodType(period['type'])
  let usedPercent = normalizedPercent(config['creditUsagePercent'])

  if (usedPercent === null) {
    // 旧形状：monthlyLimit / used 是「分」单位的数量，按比例换算成已用百分比。
    const limit = numberOf(asRecord(config['monthlyLimit'])['val'])
    const used = numberOf(asRecord(config['used'])['val'])
    if (limit !== null && limit > 0 && used !== null) {
      usedPercent = Math.max(0, Math.min(100, (used / limit) * 100))
      kind = kind ?? 'monthly'
      periodEnd = periodEnd ?? timeOf(record['billingPeriodEnd']) ?? undefined
    }
  }

  if (usedPercent !== null) {
    return {
      usedPercent,
      kind: kind ?? 'weekly',
      ...periodStart === undefined ? {} : { periodStart },
      ...periodEnd === undefined ? {} : { periodEnd },
    }
  }

  // 只有周期、没有百分比：允许返回 partial，后续由 gRPC 复核（不据此伪造 0%）。
  if (kind !== undefined && periodEnd !== undefined) {
    return {
      kind,
      ...periodStart === undefined ? {} : { periodStart },
      ...periodEnd === undefined ? {} : { periodEnd },
      periodOnly: true,
    }
  }
  return undefined
}

/* ───────────────────────── gRPC-web 解析（与 grok-login 同算法） ───────────────────────── */

/** 读 protobuf varint；越界/非规范返回 undefined。 */
function readVarint(message: Uint8Array, offset: number, allowLarge = false): { value: number; next: number } | undefined {
  let result = 0
  let next = offset
  for (let index = 0; index < 10 && next < message.length; index += 1) {
    const byte = message[next]!
    next += 1
    if (index === 9 && byte > 1) return undefined
    result += (byte & 127) * 2 ** (7 * index)
    if ((byte & 128) === 0) {
      return allowLarge || Number.isSafeInteger(result) ? { value: result, next } : undefined
    }
  }
  return undefined
}

/** 跳过未知字段。 */
function skipField(message: Uint8Array, offset: number, wire: number): number | undefined {
  if (wire === 0) return readVarint(message, offset, true)?.next
  if (wire === 1) return offset + 8 <= message.length ? offset + 8 : undefined
  if (wire === 2) {
    const length = readVarint(message, offset)
    if (length === undefined) return undefined
    const next = length.next + length.value
    return next <= message.length ? next : undefined
  }
  if (wire === 5) return offset + 4 <= message.length ? offset + 4 : undefined
  return undefined
}

/** 读 tag（field number >15 会占多个字节）。 */
function readTag(message: Uint8Array, offset: number): { field: number; wire: number; next: number } | undefined {
  const tag = readVarint(message, offset)
  if (tag === undefined || tag.value < 8 || tag.value > 4294967295) return undefined
  return { field: tag.value >>> 3, wire: tag.value & 7, next: tag.next }
}

/** 校验整条消息的已知字段 wire 类型正确且不重复。 */
function isCompleteMessage(message: Uint8Array, wires: Record<number, number>): boolean {
  let offset = 0
  const seen = new Set<number>()
  while (offset < message.length) {
    const tag = readTag(message, offset)
    if (tag === undefined) return false
    if (Object.prototype.hasOwnProperty.call(wires, tag.field)) {
      if (tag.wire !== wires[tag.field] || seen.has(tag.field)) return false
      seen.add(tag.field)
    }
    const next = skipField(message, tag.next, tag.wire)
    if (next === undefined) return false
    offset = next
  }
  return true
}

/** 读一个 length-delimited 字段的原始字节。 */
function readLengthDelimitedField(message: Uint8Array, fieldNumber: number): Uint8Array | undefined {
  let offset = 0
  while (offset < message.length) {
    const tag = readTag(message, offset)
    if (tag === undefined) return undefined
    offset = tag.next
    if (tag.wire === 2) {
      const length = readVarint(message, offset)
      if (length === undefined) return undefined
      offset = length.next
      if (length.next + length.value > message.length) return undefined
      const value = message.subarray(offset, offset + length.value)
      offset += length.value
      if (tag.field === fieldNumber) return value
      continue
    }
    const skipped = skipField(message, offset, tag.wire)
    if (skipped === undefined) return undefined
    offset = skipped
  }
  return undefined
}

/** 读 float32（wire type 5，小端）。 */
function readFloatField(message: Uint8Array, fieldNumber: number): number | undefined {
  let offset = 0
  while (offset < message.length) {
    const tag = readTag(message, offset)
    if (tag === undefined) return undefined
    offset = tag.next
    if (tag.wire === 5) {
      if (offset + 4 > message.length) return undefined
      const value = new DataView(message.buffer, message.byteOffset + offset, 4).getFloat32(0, true)
      offset += 4
      if (tag.field === fieldNumber) return value
      continue
    }
    const skipped = skipField(message, offset, tag.wire)
    if (skipped === undefined) return undefined
    offset = skipped
  }
  return undefined
}

/** 读 google.protobuf.Timestamp（field 1 seconds / 2 nanos）→ epoch 毫秒。 */
function readTimestampField(message: Uint8Array, fieldNumber: number, roundUp: boolean): number | undefined {
  const nested = readLengthDelimitedField(message, fieldNumber)
  if (nested === undefined || !isCompleteMessage(nested, { 1: 0, 2: 0 })) return undefined
  let offset = 0
  let seconds: number | undefined
  let nanos = 0
  while (offset < nested.length) {
    const tag = readTag(nested, offset)
    if (tag === undefined) return undefined
    offset = tag.next
    if (tag.wire === 0 && (tag.field === 1 || tag.field === 2)) {
      const value = readVarint(nested, offset)
      if (value === undefined) return undefined
      offset = value.next
      if (tag.field === 1) seconds = value.value
      if (tag.field === 2) {
        if (value.value > 999999999) return undefined
        nanos = value.value
      }
      continue
    }
    const skipped = skipField(nested, offset, tag.wire)
    if (skipped === undefined) return undefined
    offset = skipped
  }
  if (seconds === undefined) return undefined
  const millis = seconds * 1000 + (roundUp ? Math.ceil(nanos / 1e6) : Math.floor(nanos / 1e6))
  return Number.isFinite(millis) ? millis : undefined
}

/** 从 0x80 trailer 帧里读 grpc-status。 */
function readTrailerGrpcStatus(frame: Uint8Array): string | null | undefined {
  for (const byte of frame) {
    if (!(byte >= 32 && byte <= 126) && !(byte === 9 || byte === 10 || byte === 13)) return undefined
  }
  let status: string | undefined
  for (const line of Buffer.from(frame).toString('ascii').split(/\r\n|\n|\r/)) {
    if (line.length === 0) continue
    const colon = line.indexOf(':')
    if (colon <= 0) return undefined
    const name = line.slice(0, colon).trim().toLowerCase()
    if (name.length === 0 || /\s/.test(name)) return undefined
    if (name !== 'grpc-status') continue
    const value = line.slice(colon + 1).trim()
    if (status !== undefined && status !== value) return undefined
    status = value
  }
  return status ?? null
}

interface GrpcScan {
  message?: Uint8Array
  trailerStatus?: string
  trailerUnreadable: boolean
  ambiguousData: boolean
}

/** 遍历 gRPC-web 帧（只接受未压缩 data 0x00 与 0x80 trailer）。 */
function scanGrpcWeb(bytes: Uint8Array): GrpcScan | undefined {
  let offset = 0
  let message: Uint8Array | undefined
  let trailerStatus: string | undefined
  let trailerUnreadable = false
  let ambiguousData = false
  while (offset < bytes.length) {
    if (offset + 5 > bytes.length) return undefined
    const flags = bytes[offset]!
    const length = bytes[offset + 1]! * 16777216 + bytes[offset + 2]! * 65536 + bytes[offset + 3]! * 256 + bytes[offset + 4]!
    offset += 5
    if (offset + length > bytes.length) return undefined
    const frame = bytes.subarray(offset, offset + length)
    offset += length
    if ((flags & 128) !== 0) {
      if (flags !== 128) {
        trailerUnreadable = true
        continue
      }
      const status = readTrailerGrpcStatus(frame)
      if (status === undefined) {
        trailerUnreadable = true
        continue
      }
      if (status !== null) {
        if (trailerStatus !== undefined && trailerStatus !== status) trailerUnreadable = true
        else trailerStatus = status
      }
      continue
    }
    if (flags !== 0 || message !== undefined) ambiguousData = true
    if (flags === 0 && message === undefined) message = frame
  }
  return { message, trailerStatus, trailerUnreadable, ambiguousData }
}

/** grpc-status 必须为 0（header 或 trailer，且无矛盾）。 */
function grpcStatusAccepted(scan: GrpcScan, headerStatus: string | null | undefined): boolean {
  if (scan.trailerUnreadable) return false
  const header = headerStatus?.trim()
  if (header !== undefined && header.length > 0 && header !== '0') return false
  if (scan.trailerStatus !== undefined && scan.trailerStatus !== '0') return false
  return scan.trailerStatus === '0' || header === '0'
}

/** 按窗口长度判断周期身份（gRPC 的 proto 没有 type 字段）。 */
function kindFromBounds(startMs: number | undefined, endMs: number | undefined): AccountWindowKind | undefined {
  if (startMs === undefined || endMs === undefined || endMs <= startMs) return undefined
  const days = (endMs - startMs) / 86400000
  if (days >= 4 && days <= 12) return 'weekly'
  if (days >= 20 && days <= 45) return 'monthly'
  return undefined
}

/**
 * 解析 grok.com gRPC-web `GetGrokCreditsConfig` 响应。
 *
 * @param bytes - 响应原始字节。
 * @param options - `headerStatus` 为 HTTP grpc-status；`now` 用于活动周期判断。
 * @returns 额度事实；失败返回 undefined（不编造 0%）。
 */
export function parseXaiGrpcCredits(
  bytes: Uint8Array,
  options: { headerStatus?: string | null; now?: number } = {},
): XaiGrpcQuota | undefined {
  if (bytes.length === 0) return undefined
  const scan = scanGrpcWeb(bytes)
  if (scan?.message === undefined || !grpcStatusAccepted(scan, options.headerStatus)) return undefined
  const message = scan.message
  const envelope = readLengthDelimitedField(message, 1)
  const config = envelope ?? message
  if (!isCompleteMessage(message, envelope === undefined ? { 1: 5, 4: 2, 5: 2 } : { 1: 2 })) return undefined
  if (!isCompleteMessage(config, { 1: 5, 4: 2, 5: 2 })) return undefined

  let usedPercent = readFloatField(config, 1)
  const start = readTimestampField(config, 4, true)
  const end = readTimestampField(config, 5, false)
  const kind = kindFromBounds(start, end)
  const now = options.now ?? Date.now()
  const implicitZero = usedPercent === undefined
    && envelope !== undefined
    && !scan.ambiguousData
    && kind !== undefined
    && start !== undefined
    && end !== undefined
    && start <= now
    && now < end
  if (implicitZero) usedPercent = 0

  if (usedPercent !== undefined && (!Number.isFinite(usedPercent) || usedPercent < 0)) return undefined
  if (usedPercent === undefined && start === undefined && end === undefined) return undefined
  return {
    ...usedPercent === undefined ? {} : { usedPercent: Math.min(100, usedPercent) },
    ...kind === undefined ? {} : { kind },
    ...start === undefined ? {} : { periodStart: start },
    ...end === undefined ? {} : { periodEnd: end },
    implicitZero,
  }
}

/* ───────────────────────────── 适配器实现 ───────────────────────────── */

/** 把一次成功的额度事实折成 token-report 的周期窗口。 */
function windowOf(facts: XaiQuotaFacts & { usedPercent: number }, now: number): AccountWindow {
  const kind = facts.kind ?? 'weekly'
  const resetsAt = facts.periodEnd ?? null
  const percentUsed = Math.max(0, Math.min(100, facts.usedPercent))
  return {
    kind,
    label: WINDOW_LABELS[kind],
    percentUsed,
    percentRemaining: 100 - percentUsed,
    // 接口只给百分比：金额字段显式置 null，避免「已用 — / —」的假值。
    usedAmount: null,
    totalAmount: null,
    remainingAmount: null,
    unit: null,
    resetsAt,
    resetInSec: null,
    startsAt: facts.periodStart ?? null,
    startsAtApproximate: false,
    status: percentUsed >= 100 ? 'rate-limited' : 'ok',
    awaitingUpdate: resetsAt !== null && resetsAt <= now,
  }
}

/** 读取失败映射（不把上游响应体放进消息）。 */
function readFailure(error: unknown, timeoutMs: number): AccountQueryError {
  if (error instanceof AccountQueryError) return error
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new AccountQueryError('timeout', `读取 Grok 共享周额度超时（${timeoutMs}ms）`)
  }
  return new AccountQueryError('network', '读取 Grok 共享周额度时网络请求失败，请检查网络或代理设置')
}

/** 处理 REST 的 HTTP 状态。 */
function restFailure(status: number): AccountQueryError {
  if (status === 401) return new AccountQueryError('auth', 'Grok 订阅授权已失效：请重新打开 设置 → Grok 登录 完成授权', 401)
  if (status === 403) return new AccountQueryError('forbidden', '当前 Grok 订阅账号没有查询用量的权限（HTTP 403）', 403)
  if (status === 429) return new AccountQueryError('throttled', 'xAI 额度接口限流（HTTP 429），请稍后刷新', 429)
  if (status >= 500) return new AccountQueryError('http', `xAI 额度接口暂时不可用（HTTP ${status}）`, status)
  return new AccountQueryError('http', `xAI 额度接口返回 HTTP ${status}`, status)
}

/**
 * 调 grok.com 的 gRPC-web 额度接口（REST 缺百分比或 5xx 时复核/兜底）。
 * @param ctx - 凭据、超时与可选 fetch 注入。
 * @param now - 活动周期判定时间。
 * @returns 解析结果；解析失败返回 undefined。
 */
async function fetchGrpcCredits(ctx: AccountQueryContext, now: number): Promise<XaiGrpcQuota | undefined> {
  const doFetch = ctx.fetchImpl ?? fetch
  let response: Response
  try {
    response = await doFetch(XAI_GRPC_CREDITS_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ctx.credential}`,
        accept: 'application/grpc-web+proto',
        'content-type': 'application/grpc-web+proto',
        'x-grpc-web': '1',
        origin: 'https://grok.com',
        referer: 'https://grok.com/?_s=usage',
        'x-xai-token-auth': 'xai-grok-cli',
        'x-grok-client-version': XAI_CLIENT_VERSION,
        'user-agent': 'dsh-szg-token-report/xai-usage',
      },
      body: XAI_GRPC_EMPTY_FRAME,
      redirect: 'error',
      signal: AbortSignal.timeout(ctx.timeoutMs),
    })
  } catch (error) {
    throw readFailure(error, ctx.timeoutMs)
  }
  if (!response.ok) {
    try { await response.text() } catch { /* 错误体不进入消息 */ }
    throw restFailure(response.status)
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_XAI_BODY_BYTES) return undefined
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    throw readFailure(error, ctx.timeoutMs)
  }
  if (bytes.length > MAX_XAI_BODY_BYTES) return undefined
  return parseXaiGrpcCredits(bytes, { headerStatus: response.headers.get('grpc-status'), now })
}

/** 判断 REST 周期与 gRPC 周期是否一致（允许毫秒级四舍五入差 1ms）。 */
function samePeriod(rest: XaiQuotaFacts, grpc: XaiGrpcQuota): boolean {
  if (rest.periodStart === undefined || rest.periodEnd === undefined) return false
  if (grpc.periodStart === undefined || grpc.periodEnd === undefined) return false
  return Math.abs(rest.periodStart - grpc.periodStart) <= 1 && Math.abs(rest.periodEnd - grpc.periodEnd) <= 1
}

/** Grok（X 订阅）共享周额度适配器。 */
export const xaiUsageAdapter: AccountAdapter = {
  id: 'xai-usage',
  defaultBaseUrl: XAI_BILLING_BASE,
  allowsBaseUrlOverride: false,
  async query(ctx) {
    const now = Date.now()
    const base = ctx.baseUrl.replace(/\/+$/, '')
    const doFetch = ctx.fetchImpl ?? fetch
    let restFacts: XaiQuotaFacts | undefined

    let response: Response
    try {
      response = await doFetch(`${base}/v1/billing?format=credits`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${ctx.credential}`,
          accept: 'application/json',
          'x-xai-token-auth': 'xai-grok-cli',
          'x-grok-client-version': XAI_CLIENT_VERSION,
          'user-agent': 'dsh-szg-token-report/xai-usage',
        },
        signal: AbortSignal.timeout(ctx.timeoutMs),
      })
    } catch (error) {
      throw readFailure(error, ctx.timeoutMs)
    }

    let restStatus = 0
    if (!response.ok) {
      restStatus = response.status
      if (restStatus < 500) throw restFailure(restStatus)
      // 5xx 不直接判死：同一凭据走 grok.com 的 gRPC-web 可能仍能读到额度。
      try { await response.text() } catch { /* 响应体不进入消息 */ }
    } else {
      let restText: string
      try {
        restText = await response.text()
      } catch (error) {
        throw readFailure(error, ctx.timeoutMs)
      }
      if (restText.length > MAX_XAI_BODY_BYTES) {
        throw new AccountQueryError('malformed', 'Grok 额度接口响应过大，已放弃解析')
      }
      let restBody: unknown
      try {
        restBody = JSON.parse(restText)
      } catch {
        throw new AccountQueryError('malformed', 'Grok 额度接口返回的不是合法 JSON（接口可能已变更）')
      }
      restFacts = parseXaiBilling(restBody)
      if (restFacts === undefined) {
        throw new AccountQueryError('malformed', 'Grok 额度接口没有返回可识别的周期或用量字段（接口可能已变更）')
      }
      if (restFacts.usedPercent !== undefined) {
        return { windows: [windowOf(restFacts as XaiQuotaFacts & { usedPercent: number }, now)] }
      }
    }

    // REST 只给周期（creditUsagePercent 省略，通常代表 0%）或 REST 5xx：用 gRPC-web 复核。
    let grpc: XaiGrpcQuota | undefined
    try {
      grpc = await fetchGrpcCredits(ctx, now)
    } catch (error) {
      if (restStatus >= 500) {
        const failure = readFailure(error, ctx.timeoutMs)
        throw new AccountQueryError('http', `xAI REST 额度接口暂时不可用（HTTP ${restStatus}），gRPC-web 复核也失败：${failure.message}`, restStatus)
      }
      throw readFailure(error, ctx.timeoutMs)
    }
    if (grpc === undefined) {
      if (restStatus >= 500) {
        throw new AccountQueryError('http', `xAI REST 额度接口暂时不可用（HTTP ${restStatus}），gRPC-web 复核也没有给出可确认的结果`, restStatus)
      }
      throw new AccountQueryError('malformed', 'Grok 额度接口没有返回用量百分比，gRPC-web 复核也没有给出可确认的结果（接口可能已变更）')
    }
    if (grpc.implicitZero) {
      if (restFacts !== undefined && !samePeriod(restFacts, grpc)) {
        throw new AccountQueryError('malformed', 'Grok 额度接口的 REST 与 gRPC-web 周期不一致，不能按 0% 处理')
      }
      return {
        windows: [windowOf({ ...restFacts, ...grpc, usedPercent: 0, kind: grpc.kind ?? restFacts?.kind ?? 'weekly' }, now)],
        note: 'X 订阅共享周额度与 Grok / Grok Build 共用。xAI 接口未显式返回用量百分比；按协议默认值显示 0% 已用。xAI 公开 API（API key）另行按量计费。',
      }
    }
    if (grpc.usedPercent === undefined) {
      throw new AccountQueryError('malformed', 'Grok 额度接口没有给出可确认的用量百分比或活动周期')
    }
    const periodStart = grpc.periodStart ?? restFacts?.periodStart
    const periodEnd = grpc.periodEnd ?? restFacts?.periodEnd
    return {
      windows: [windowOf({
        usedPercent: grpc.usedPercent,
        kind: grpc.kind ?? restFacts?.kind ?? 'weekly',
        ...periodStart === undefined ? {} : { periodStart },
        ...periodEnd === undefined ? {} : { periodEnd },
      }, now)],
    }
  },
}

/** 仅供适配器自检：把一组事实折成窗口（不参与实际查询）。 */
export function xaiWindowForTest(facts: XaiQuotaFacts & { usedPercent: number }, now = Date.now()): AccountWindow {
  return windowOf(facts, now)
}
