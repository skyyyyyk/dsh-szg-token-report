/**
 * 用量索引：会话日志 → 用量行的记忆化集合。
 *
 * 三层来源，一层集合：
 *  - **会话日志**（权威）：按文件 `(size, mtimeMs)` 判断是否需要重读；未变化的会话跳过。
 *  - **实时事件**（最新）：宿主 `session/event` 里的 `assistant/message` 立即并入，
 *    于是「刚聊完一轮」的消耗不必等日志落盘就能出现在报表里。
 *  - **工具桥用量**（旁路）：工具桥的 python 侧把视觉/搜索等辅助调用写进自己的
 *    小型 SQLite；存在时一并读入，让报表覆盖主对话之外的消耗。
 *
 * 去重键是 `sessionId + seq`：一次模型调用在会话日志里恰好一条 `assistant/message`，
 * 实时行与扫描行因此天然幂等。
 *
 * 磁盘缓存（`$DSH_HOME/szg-token-report/usage-cache.json`）只是**加速件**：
 * 删除它只会让下一次报表重扫全部日志，不会丢任何事实。
 *
 * @module dsh-szg-token-report/index-store
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DATA_DIR_NAME, parseLocalStamp } from './pricing.ts'
import { rowFromEvent, listSessionLogsAsync, scanSessionLogAsync } from './scan.ts'
import { countOf, stringOf } from './text.ts'
import type { UsageRow } from './pricing-types.ts'
import type { IndexMeta } from './protocol.ts'

/** 磁盘缓存文件名。 */
const CACHE_FILE = 'usage-cache.json'

/** 磁盘缓存格式版本（结构变化时递增，旧缓存按缺失处理）。 */
const CACHE_VERSION = 1

/** 实时行保留上限（超出丢弃最旧的，报表只关心近处）。 */
const LIVE_ROW_LIMIT = 4000

/** 索引器配置。 */
export interface IndexerConfig {
  /** dsh home 绝对路径。 */
  dshHome: string
  /** 索引新鲜度（毫秒）：TTL 内直接复用，0 = 每次重扫。 */
  ttlMs: number
  /** 工具桥用量库路径；空串 = 不读。 */
  toolUsageDb: string
}

/** 索引快照。 */
export interface IndexSnapshot {
  /** 全部用量行（升序按时间排序）。 */
  rows: UsageRow[]
  /** 索引元信息。 */
  meta: IndexMeta
}

/** 单个日志文件的缓存状态。 */
interface FileState {
  /** 文件字节数。 */
  size: number
  /** mtime 毫秒。 */
  mtimeMs: number
  /** 事件行数。 */
  events: number
  /** 坏行数。 */
  badLines: number
}

/** 磁盘缓存结构：按日志文件路径索引，命中判据是该文件的 `(size, mtimeMs)`。 */
interface CacheFile {
  version: number
  savedAt: number
  files: Record<string, FileState & { sessionId: string; rows: UsageRow[] }>
}

/**
 * 用量索引器。
 */
export class UsageIndexer {
  private readonly rowsByKey = new Map<string, UsageRow>()

  private readonly liveRows = new Map<string, UsageRow>()

  private readonly files = new Map<string, FileState & { sessionId: string }>()

  private readonly sessionsRoot: string

  private readonly cachePath: string

  private meta: IndexMeta | null = null

  private inflight: Promise<IndexSnapshot> | null = null

  private diskLoaded = false

  private saveScheduled = false

  private readonly config: IndexerConfig

  /**
   * @param config - 索引器配置。
   */
  constructor(config: IndexerConfig) {
    this.config = config
    this.sessionsRoot = join(config.dshHome, 'sessions')
    this.cachePath = join(config.dshHome, DATA_DIR_NAME, CACHE_FILE)
  }

  /** 会话日志根目录（诊断用）。 */
  get root(): string {
    return this.sessionsRoot
  }

  /** 磁盘缓存路径（诊断用）。 */
  get cacheFilePath(): string {
    return this.cachePath
  }

  /**
   * 取一份索引快照（必要时重建）。
   * @param options - `force` = 忽略 TTL 与文件缓存，全量重扫。
   * @returns 索引快照。
   */
  async snapshot(options: { force?: boolean } = {}): Promise<IndexSnapshot> {
    const now = Date.now()
    if (options.force !== true && this.meta !== null && now - this.meta.scannedAt < this.config.ttlMs) {
      return { rows: this.allRows(), meta: { ...this.meta, cached: true, generatedAt: now } }
    }
    // 同一时刻只允许一次重建：并发请求共享同一次扫描。
    if (this.inflight !== null) return this.inflight
    this.inflight = this.rebuild(options.force === true).finally(() => { this.inflight = null })
    return this.inflight
  }

  /**
   * 并入一条实时事件（宿主 `session/event` 的载荷）。
   * @param sessionId - 会话 id。
   * @param event - 事件对象（只读叶子字段）。
   * @returns 是否并入了一行用量。
   */
  observe(sessionId: string, event: unknown): boolean {
    const row = rowFromEvent(event, sessionId)
    if (row === null) return false
    this.mergeRow(this.liveRows, row)
    while (this.liveRows.size > LIVE_ROW_LIMIT) {
      const oldest = this.liveRows.keys().next()
      if (oldest.done === true) break
      this.liveRows.delete(oldest.value)
    }
    return true
  }

  /** 当前已知的无会话归因的实时行数（诊断用）。 */
  get liveCount(): number {
    return this.liveRows.size
  }

  /**
   * 重建索引。
   * @param force - 是否忽略文件缓存强制重扫。
   * @returns 索引快照。
   */
  private async rebuild(force: boolean): Promise<IndexSnapshot> {
    const started = Date.now()
    this.loadDiskCache()
    const refs = await listSessionLogsAsync(this.sessionsRoot)
    const failed: Array<{ sessionId: string; error: string }> = []
    let events = 0
    let badLines = 0
    const present = new Set<string>()

    for (const ref of refs) {
      present.add(ref.path)
      const cached = force ? undefined : this.files.get(ref.path)
      if (cached !== undefined && cached.size === ref.size && cached.mtimeMs === ref.mtimeMs) {
        events += cached.events
        badLines += cached.badLines
        continue
      }
      try {
        const result = await scanSessionLogAsync(ref)
        this.replaceSession(ref.sessionId, result.rows)
        this.files.set(ref.path, {
          sessionId: ref.sessionId,
          size: ref.size,
          mtimeMs: ref.mtimeMs,
          events: result.events,
          badLines: result.badLines,
        })
        events += result.events
        badLines += result.badLines
      } catch (error) {
        failed.push({ sessionId: ref.sessionId, error: error instanceof Error ? error.message : String(error) })
      }
    }

    // 文件消失（归档/删除）→ 摘掉它贡献的行，别让报表继续算已经不存在的会话。
    for (const [path, state] of [...this.files.entries()]) {
      if (present.has(path)) continue
      this.replaceSession(state.sessionId, [])
      this.files.delete(path)
    }

    const toolRows = await this.loadToolRows()
    for (const row of toolRows) this.mergeRow(this.rowsByKey, row)

    const rows = this.allRows()
    const tookMs = Date.now() - started
    this.meta = {
      sessionsRoot: this.sessionsRoot,
      logs: refs.length,
      events,
      rows: rows.length,
      badLines,
      tookMs,
      scannedAt: Date.now(),
      generatedAt: Date.now(),
      cached: false,
      failed,
    }
    this.scheduleDiskSave()
    return { rows, meta: this.meta }
  }

  /**
   * 用一次扫描的结果替换某个会话的全部行（会话内事件可能被重写/截断，按会话整体替换最稳）。
   * @param sessionId - 会话 id。
   * @param rows - 该会话的最新行。
   */
  private replaceSession(sessionId: string, rows: readonly UsageRow[]): void {
    const prefix = `${sessionId}\u0000`
    for (const key of [...this.rowsByKey.keys()]) {
      if (key.startsWith(prefix)) this.rowsByKey.delete(key)
    }
    for (const row of rows) this.mergeRow(this.rowsByKey, row)
  }

  /**
   * 写入一行（按 `sessionId + seq` 幂等）。
   * @param target - 目标集合。
   * @param row - 用量行。
   */
  private mergeRow(target: Map<string, UsageRow>, row: UsageRow): void {
    target.set(`${row.sessionId}\u0000${row.seq}\u0000${row.origin}\u0000${row.source}`, row)
  }

  /**
   * 全部行（文件行 + 实时行，按时间升序）。
   * @returns 用量行数组。
   */
  private allRows(): UsageRow[] {
    const merged = new Map(this.rowsByKey)
    for (const [key, row] of this.liveRows) merged.set(key, row)
    return [...merged.values()].sort((left, right) => left.ts - right.ts)
  }

  /**
   * 读工具桥用量库（存在且驱动可用时）。
   * @returns 工具类用量行；任何失败都退化为空数组。
   */
  private async loadToolRows(): Promise<UsageRow[]> {
    if (this.config.toolUsageDb.length === 0 || !existsSync(this.config.toolUsageDb)) return []
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(this.config.toolUsageDb, { readOnly: true })
      try {
        const statement = db.prepare(
          'SELECT ts, session_id, model, prompt, completion, total, cache_hit, cache_miss, source, units FROM token_log',
        )
        const out: UsageRow[] = []
        for (const record of statement.all() as Array<Record<string, unknown>>) {
          const ts = parseLocalStamp(stringOf(record['ts']))
          if (!Number.isFinite(ts)) continue
          // 工具库把 prompt 拆成命中/未命中两部分，与 dsh 的互斥分桶口径一致：
          // 命中部分归 cacheReadTokens，未命中部分才是未缓存输入。
          const cacheHit = countOf(record['cache_hit'])
          const cacheMiss = countOf(record['cache_miss'])
          const outputTokens = countOf(record['completion'])
          const source = stringOf(record['source'])
          out.push({
            ts,
            origin: 'tool',
            source: source.length > 0 ? source : 'tool',
            sessionId: stringOf(record['session_id']),
            seq: 0,
            provider: '',
            model: stringOf(record['model']),
            units: countOf(record['units']),
            inputTokens: cacheMiss,
            outputTokens,
            cacheReadTokens: cacheHit,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: countOf(record['total']) || (cacheHit + cacheMiss + outputTokens),
          })
        }
        return out
      } finally {
        db.close()
      }
    } catch (error) {
      process.stderr.write(`[szg-token-report] 工具用量库读取失败（已忽略）：${String(error)}\n`)
      return []
    }
  }

  /** 读磁盘缓存（只读一次；损坏或版本不符按缺失处理）。 */
  private loadDiskCache(): void {
    if (this.diskLoaded) return
    this.diskLoaded = true
    try {
      if (!existsSync(this.cachePath)) return
      // 缓存文件是外部数据：先当 unknown，再逐层收窄，避免用类型声明代替运行时校验。
      const parsed: unknown = JSON.parse(readFileSync(this.cachePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return
      const root = parsed as Record<string, unknown>
      if (root['version'] !== CACHE_VERSION) return
      const files = root['files']
      if (typeof files !== 'object' || files === null) return
      for (const [path, raw] of Object.entries(files as Record<string, unknown>)) {
        if (typeof raw !== 'object' || raw === null) continue
        const state = raw as Record<string, unknown>
        const rows = state['rows']
        if (!Array.isArray(rows)) continue
        const sessionId = stringOf(state['sessionId'])
        for (const item of rows as unknown[]) {
          if (typeof item !== 'object' || item === null) continue
          const row = item as Record<string, unknown>
          if (typeof row['ts'] !== 'number' || typeof row['seq'] !== 'number') continue
          this.mergeRow(this.rowsByKey, { ...(item as UsageRow), sessionId })
        }
        this.files.set(path, {
          sessionId,
          size: typeof state['size'] === 'number' ? state['size'] : -1,
          mtimeMs: typeof state['mtimeMs'] === 'number' ? state['mtimeMs'] : -1,
          events: countOf(state['events']),
          badLines: countOf(state['badLines']),
        })
      }
    } catch {
      // 缓存损坏 = 下一次全量重扫，不影响正确性。
    }
  }

  /** 节流落盘（同一拍内多次触发只写一次）。 */
  private scheduleDiskSave(): void {
    if (this.saveScheduled) return
    this.saveScheduled = true
    setImmediate(() => {
      this.saveScheduled = false
      this.saveDiskCache()
    })
  }

  /** 落盘缓存（失败只记日志：缓存是加速件，不是事实来源）。 */
  private saveDiskCache(): void {
    try {
      const rowsBySession = new Map<string, UsageRow[]>()
      for (const row of this.rowsByKey.values()) {
        const bucket = rowsBySession.get(row.sessionId)
        if (bucket === undefined) rowsBySession.set(row.sessionId, [row])
        else bucket.push(row)
      }
      const files: CacheFile['files'] = {}
      for (const [path, state] of this.files) {
        files[path] = {
          size: state.size,
          mtimeMs: state.mtimeMs,
          events: state.events,
          badLines: state.badLines,
          sessionId: state.sessionId,
          rows: rowsBySession.get(state.sessionId) ?? [],
        }
      }
      mkdirSync(dirname(this.cachePath), { recursive: true })
      writeFileSync(this.cachePath, JSON.stringify({ version: CACHE_VERSION, savedAt: Date.now(), files }), 'utf8')
    } catch (error) {
      process.stderr.write(`[szg-token-report] 缓存落盘失败（已忽略）：${String(error)}\n`)
    }
  }
}
