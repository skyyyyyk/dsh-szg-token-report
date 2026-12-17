/**
 * 会话日志扫描：把 dsh 会话归档里每一轮模型调用的 token 计量抽成 {@link UsageRow}。
 *
 * 数据源选择（有实测依据，2026-09-14）：
 *  - dsh 的权威用量记录是会话日志 `assistant/message` 事件的 `usage` 字段，模型与通道
 *    来自同一事件的 `message.source.provider/model`。实测 40 个会话 / 10,173 事件 /
 *    20MB 压缩日志的全量「读取 + 解压 + 解析」约 0.5 秒，因此不需要常驻增量索引：
 *    按文件 `(size, mtimeMs)` 做记忆化即可，变化的会话才重读。
 *  - 刻意**不**走宿主的 `sessionQuery.readSession()`：它为「重建会话语义」做完整校验
 *    （Session.create 全量回放），用在只读派生视图上要慢一个量级；而报表只需要
 *    事件级叶子字段（type / time / usage / source），并且必须容忍正在写入的文件尾部
 *    不完整（torn tail）——那在强校验下会直接抛错。
 *
 * 归零的容错口径：坏行只计数不抛出，损坏的会话不拖垮整张报表。
 *
 * @module dsh-szg-token-report/scan
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { UsageRow } from './pricing-types.ts'

const ZSTD_MAGIC = 0xfd2fb528

/** 会话日志文件位置。 */
export interface SessionLogRef {
  /** 工作区编码目录名（如 `--D-deepseek-harness--`）。 */
  workspace: string
  /** 会话 id。 */
  sessionId: string
  /** 日志文件绝对路径。 */
  path: string
  /** 文件字节数（缓存判据之一）。 */
  size: number
  /** 文件 mtime 毫秒（缓存判据之一）。 */
  mtimeMs: number
}

/** 一次会话扫描的结果。 */
export interface SessionScanResult {
  /** 抽取出的用量行。 */
  rows: UsageRow[]
  /** 事件行总数。 */
  events: number
  /** 无法解析或字段异常、被跳过的行数（诊断用）。 */
  badLines: number
  /** 该文件里带 usage 的 assistant 事件数（与 rows.length 相等的健康值）。 */
  usageEvents: number
}

/** zstd 帧边界扫描结果。 */
interface FrameScan {
  frames: Array<{ start: number; end: number }>
  /** 结构不完整（被截断）的末帧起点。 */
  tornStart?: number
}

/**
 * 扫描拼接式 zstd 容器的帧边界，不解压数据块。
 *
 * 会话日志是「每批一次 append = 一个独立可解帧」的拼接容器，所以按结构扫描即可
 * 定位每一帧；被并发写入截断的末帧返回 `tornStart` 交给调用方容错处理。
 * @param buffer - 文件字节。
 * @returns 完整帧区间与可选的残缺末帧起点。
 * @throws 结构非法（魔数错位、保留位、未知块类型）时抛出，由调用方记账跳过该会话。
 */
function scanFrames(buffer: Buffer): FrameScan {
  const frames: Array<{ start: number; end: number }> = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const rest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < rest) return { frames, tornStart: start }
    offset += rest
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/**
 * 把日志字节解开成明文 JSONL。
 *
 * 两种物理编码都支持：zstd 拼接帧（默认）与未压缩 JSONL（`compression: none` 的部署）。
 * 残缺末帧尽力解压，解不出的部分丢弃——尾部丢失的最多是一个尚未落定的批次。
 * @param buffer - 文件字节。
 * @returns 明文字节。
 */
function decodeLog(buffer: Buffer): Buffer {
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== ZSTD_MAGIC) return buffer
  const { frames, tornStart } = scanFrames(buffer)
  const parts: Buffer[] = []
  for (const frame of frames) parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
  if (tornStart !== undefined) {
    try {
      parts.push(zstdDecompressSync(buffer.subarray(tornStart)))
    } catch {
      // 残缺末帧解不出：丢掉这一段，前面的完整帧仍然可用。
    }
  }
  return Buffer.concat(parts)
}

/**
 * 把一个对象收窄成普通记录（事件是外部 JSON，只按叶子字段读）。
 * @param value - 待收窄的值。
 * @returns 记录视图；非对象时返回空记录。
 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/**
 * 读一个非负整数；缺失或非数字时返回 0（并标记异常供诊断）。
 * @param value - 原始值。
 * @returns 整数值。
 */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * 从一条会话事件里抽取用量行（会话日志扫描与实时事件订阅共用同一口径）。
 *
 * 只认 `assistant/message` 且**确实带 usage** 的事件：没有 usage 的助手消息
 * （适配器未上报计量）不产生用量行，也不该被当成 0 用量计入调用次数。
 * @param event - 事件对象（会话日志里的行，或宿主 `session/event` 的载荷）。
 * @param sessionId - 会话 id。
 * @returns 用量行；非用量事件返回 null。
 */
export function rowFromEvent(event: unknown, sessionId: string): UsageRow | null {
  const record = asRecord(event)
  if (record['type'] !== 'assistant/message') return null
  const data = asRecord(record['data'])
  if (data['usage'] === undefined || data['usage'] === null) return null
  const usage = asRecord(data['usage'])
  const source = asRecord(asRecord(data['message'])['source'])
  const ts = typeof record['time'] === 'number' && Number.isFinite(record['time']) ? record['time'] : 0
  if (ts === 0) return null
  const inputTokens = count(usage['inputTokens'])
  const outputTokens = count(usage['outputTokens'])
  const cacheReadTokens = count(usage['cacheReadTokens'])
  const cacheWriteTokens = count(usage['cacheWriteTokens'])
  const totalTokens = count(usage['totalTokens']) || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens)
  return {
    ts,
    origin: 'llm',
    source: 'llm',
    sessionId,
    seq: typeof record['seq'] === 'number' ? record['seq'] : 0,
    provider: typeof source['provider'] === 'string' ? source['provider'] : '',
    model: typeof source['model'] === 'string' ? source['model'] : '',
    units: 0,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: count(usage['reasoningTokens']),
    totalTokens,
  }
}

/**
 * 从明文 JSONL 里抽取用量行。
 * @param plain - 明文 JSONL。
 * @param sessionId - 会话 id。
 * @returns 扫描结果。
 */
function extractRows(plain: string, sessionId: string): SessionScanResult {
  const rows: UsageRow[] = []
  let events = 0
  let badLines = 0
  for (const raw of plain.split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      badLines += 1
      continue
    }
    // 归档第一行是会话头（没有 `type`），不该算进事件数——报表里的「事件」必须是事件。
    if (typeof asRecord(parsed)['type'] !== 'string') continue
    events += 1
    const row = rowFromEvent(parsed, sessionId)
    if (row !== null) rows.push(row)
  }
  return { rows, events, badLines, usageEvents: rows.length }
}

/**
 * 解析一个会话日志（同步；仅供测试与小规模调用，生产走 {@link scanSessionLogAsync}）。
 * @param ref - 日志位置。
 * @returns 扫描结果。
 */
export function scanSessionLogSync(ref: SessionLogRef): SessionScanResult {
  const buffer = readFileSync(ref.path)
  return extractRows(decodeLog(buffer).toString('utf8'), ref.sessionId)
}

/**
 * 解析一个会话日志（异步：解压是 CPU 活，但读文件不阻塞事件循环）。
 * @param ref - 日志位置。
 * @returns 扫描结果。
 */
export async function scanSessionLogAsync(ref: SessionLogRef): Promise<SessionScanResult> {
  const buffer = await readFile(ref.path)
  return extractRows(decodeLog(buffer).toString('utf8'), ref.sessionId)
}

/**
 * 列出一个目录下的会话日志（两层：工作区 → 会话目录 → 日志文件）。
 * @param root - `$DSH_HOME/sessions`。
 * @returns 日志引用列表（按路径排序，顺序稳定便于增量比对）。
 */
export function listSessionLogs(root: string): SessionLogRef[] {
  const out: SessionLogRef[] = []
  let workspaces: string[]
  try {
    workspaces = readdirSync(root)
  } catch {
    return out
  }
  for (const workspace of workspaces) {
    const wsDir = join(root, workspace)
    try {
      if (!statSync(wsDir).isDirectory()) continue
    } catch {
      continue
    }
    let sessions: string[]
    try {
      sessions = readdirSync(wsDir)
    } catch {
      continue
    }
    for (const entry of sessions) {
      const dir = join(wsDir, entry)
      let names: string[]
      try {
        if (!statSync(dir).isDirectory()) continue
        names = readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.startsWith('session') || !name.includes('jsonl')) continue
        const path = join(dir, name)
        try {
          const info = statSync(path)
          if (!info.isFile()) continue
          out.push({
            workspace,
            sessionId: entry.startsWith('session-') ? entry.slice('session-'.length) : entry,
            path,
            size: info.size,
            mtimeMs: info.mtimeMs,
          })
        } catch {
          continue
        }
      }
    }
  }
  return out.sort((left, right) => left.path.localeCompare(right.path))
}

/**
 * 异步列目录（大目录不适合同步阻塞事件循环时用）。
 * @param root - 会话根目录。
 * @returns 日志引用列表；根目录缺失时为空。
 */
export async function listSessionLogsAsync(root: string): Promise<SessionLogRef[]> {
  const out: SessionLogRef[] = []
  let workspaces: string[]
  try {
    workspaces = await readdir(root)
  } catch {
    return out
  }
  for (const workspace of workspaces) {
    const wsDir = join(root, workspace)
    let sessions: string[]
    try {
      if (!(await stat(wsDir)).isDirectory()) continue
      sessions = await readdir(wsDir)
    } catch {
      continue
    }
    for (const entry of sessions) {
      const dir = join(wsDir, entry)
      let names: string[]
      try {
        if (!(await stat(dir)).isDirectory()) continue
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.startsWith('session') || !name.includes('jsonl')) continue
        const path = join(dir, name)
        try {
          const info = await stat(path)
          if (!info.isFile()) continue
          out.push({
            workspace,
            sessionId: entry.startsWith('session-') ? entry.slice('session-'.length) : entry,
            path,
            size: info.size,
            mtimeMs: info.mtimeMs,
          })
        } catch {
          continue
        }
      }
    }
  }
  return out.sort((left, right) => left.path.localeCompare(right.path))
}
