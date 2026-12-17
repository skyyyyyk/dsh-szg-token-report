/**
 * 会话日志扫描契约测试：zstd 多帧解码、容错、字段抽取。
 *
 * 用真实的压缩往返（不是桩）验证「dsh 会话日志 → 用量行」这条管道：
 * 帧拼接方式与宿主写入路径一致（头帧 + 事件帧各自独立可解），
 * 被并发写入截断的末帧也要能丢掉而保住前面的完整记录。
 *
 * @module dsh-szg-token-report/tests/scan
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { rowFromEvent, scanSessionLogSync, type SessionLogRef } from '../src/scan.ts'

/** 一条带用量的 assistant 事件。 */
function assistantEvent(seq: number, time: number, usage: Record<string, number>, model = 'deepseek-flash', provider = 'deepseek-official'): unknown {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: 1,
      step: seq,
      message: { role: 'assistant', content: [], source: { kind: 'model', provider, model } },
      stream: [],
      usage,
    },
  }
}

/** 写一个临时会话日志（头帧 + 事件帧，与宿主的两帧结构一致）。 */
function writeLog(events: unknown[], compression: 'zstd' | 'none' = 'zstd'): SessionLogRef {
  const dir = mkdtempSync(join(tmpdir(), 'szgtr-'))
  const path = join(dir, 'session.v3.jsonl.zstd')
  const header = `${JSON.stringify({ version: 3, id: 'sess-1', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n`
  const body = `${events.map(event => JSON.stringify(event)).join('\n')}\n`
  const buffer = compression === 'zstd'
    ? Buffer.concat([zstdCompressSync(header), zstdCompressSync(body)])
    : Buffer.from(header + body, 'utf8')
  writeFileSync(path, buffer)
  return { workspace: 'ws', sessionId: 'sess-1', path, size: buffer.length, mtimeMs: Date.now() }
}

describe('rowFromEvent', () => {
  it('抽取 usage 与模型通道；无 usage 的助手消息不算用量', () => {
    const withUsage = rowFromEvent(assistantEvent(7, 1_700_000_000_000, {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cacheReadTokens: 900,
    }), 'sess-1')
    expect(withUsage).not.toBeNull()
    expect(withUsage?.seq).toBe(7)
    expect(withUsage?.model).toBe('deepseek-flash')
    expect(withUsage?.provider).toBe('deepseek-official')
    expect(withUsage?.cacheReadTokens).toBe(900)
    expect(withUsage?.origin).toBe('llm')

    const without = rowFromEvent({ type: 'assistant/message', seq: 1, time: 1, data: { message: {} } }, 'sess-1')
    expect(without).toBeNull()
    expect(rowFromEvent({ type: 'user/message', seq: 2, time: 2, data: {} }, 'sess-1')).toBeNull()
  })

  it('总量缺失时用输入 + 输出 + 缓存推导，非法计数归零', () => {
    const row = rowFromEvent(assistantEvent(1, 1_700_000_000_000, {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
    }), 'sess-1')
    expect(row?.totalTokens).toBe(20)
    const malformed = rowFromEvent(assistantEvent(2, 1_700_000_000_000, {
      inputTokens: -5,
      outputTokens: Number.NaN,
    }), 'sess-1')
    expect(malformed?.inputTokens).toBe(0)
    expect(malformed?.outputTokens).toBe(0)
  })
})

describe('scanSessionLogSync', () => {
  it('解压多帧 zstd 并抽出全部用量行', () => {
    const ref = writeLog([
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      assistantEvent(1, 1_700_000_000_000, { inputTokens: 10, outputTokens: 2, totalTokens: 12 }),
      { type: 'tool/call', seq: 2, time: 3, data: { name: 'x' } },
      assistantEvent(3, 1_700_000_060_000, { inputTokens: 20, outputTokens: 4, totalTokens: 24 }),
    ])
    const result = scanSessionLogSync(ref)
    expect(result.rows).toHaveLength(2)
    expect(result.events).toBe(4)
    expect(result.badLines).toBe(0)
    expect(result.rows[1]?.ts).toBe(1_700_000_060_000)
  })

  it('未压缩日志同样可读（compression: none 的部署）', () => {
    const ref = writeLog([
      assistantEvent(1, 1_700_000_000_000, { inputTokens: 5, outputTokens: 1, totalTokens: 6 }),
    ], 'none')
    expect(scanSessionLogSync(ref).rows).toHaveLength(1)
  })

  it('坏行只计数不抛出，损坏会话不拖垮整张报表', () => {
    const dir = mkdtempSync(join(tmpdir(), 'szgtr-'))
    const path = join(dir, 'session.v3.jsonl.zstd')
    const header = `${JSON.stringify({ version: 3, id: 'sess-2', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n`
    const body = `${JSON.stringify(assistantEvent(1, 1_700_000_000_000, { inputTokens: 1, outputTokens: 1, totalTokens: 2 }))}\n{ broken json\n`
    const buffer = Buffer.concat([zstdCompressSync(header), zstdCompressSync(body)])
    writeFileSync(path, buffer)
    const result = scanSessionLogSync({ workspace: 'ws', sessionId: 'sess-2', path, size: buffer.length, mtimeMs: Date.now() })
    expect(result.rows).toHaveLength(1)
    expect(result.badLines).toBe(1)
  })

  it('残缺末帧被丢弃，前面的完整帧仍然可用（并发写入的真实形态）', () => {
    const ref = writeLog([
      assistantEvent(1, 1_700_000_000_000, { inputTokens: 7, outputTokens: 3, totalTokens: 10 }),
    ])
    // 追加半帧：模拟另一个进程正在写入。
    const whole = readFileSync(ref.path)
    const torn = Buffer.concat([whole, zstdCompressSync('{"type":"assistant/message"').subarray(0, 20)])
    writeFileSync(ref.path, torn)
    const result = scanSessionLogSync(ref)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]?.inputTokens).toBe(7)
  })
})
