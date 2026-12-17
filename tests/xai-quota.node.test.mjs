/**
 * xai-usage 适配器的 Node 原生回归（不依赖 vitest；本地可用 `node --test` 直接跑）。
 *
 * 覆盖：REST 有百分比 / 只有周期 / 旧 monthlyLimit 形状；gRPC-web 真实捕获响应
 * （proto3 隐式 0% 必须只在完整且活动的周期内成立）；REST + gRPC 周期不一致时拒绝。
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { AccountQueryError } from '../src/accounts/types.ts'
import { parseXaiBilling, parseXaiGrpcCredits, xaiUsageAdapter } from '../src/accounts/adapters/xai.ts'

const REAL_GRPC_EMPTY_USAGE_HEX = '000000004e0a4c220b089ab585d90610c0bec8652a0b089aaaaad90610c0bec865421c0802120b089ab585d90610c0bec8651a0b089aaaaad90610c0bec865580162006801720c08011a0022060880d9dbd906800000000f677270632d7374617475733a300d0a'
const NOW = Date.parse('2026-12-16T03:50:00Z')
const PERIOD = {
  type: 'USAGE_PERIOD_TYPE_WEEKLY',
  start: '2026-12-15T15:19:54.213+00:00',
  end: '2026-12-22T15:19:54.213+00:00',
}

test('parseXaiBilling: explicit percent, period-only and legacy shapes', () => {
  const explicit = parseXaiBilling({ config: { creditUsagePercent: 37.5, currentPeriod: PERIOD } })
  assert.equal(explicit.usedPercent, 37.5)
  assert.equal(explicit.kind, 'weekly')
  assert.equal(explicit.periodStart, Date.parse(PERIOD.start))
  assert.equal(explicit.periodEnd, Date.parse(PERIOD.end))

  const partial = parseXaiBilling({ config: { currentPeriod: PERIOD, isUnifiedBillingUser: true } })
  assert.equal(partial.usedPercent, undefined)
  assert.equal(partial.periodOnly, true)
  assert.equal(partial.kind, 'weekly')

  const legacy = parseXaiBilling({
    config: { monthlyLimit: { val: 1000 }, used: { val: 250 } },
    billingPeriodEnd: '2027-01-01T00:00:00Z',
  })
  assert.equal(legacy.usedPercent, 25)
  assert.equal(legacy.kind, 'monthly')

  assert.equal(parseXaiBilling({}), undefined)
  assert.equal(parseXaiBilling({ config: {} }), undefined)
})

test('parseXaiGrpcCredits: implicit 0 only for a complete active weekly period', () => {
  const bytes = Uint8Array.from(Buffer.from(REAL_GRPC_EMPTY_USAGE_HEX, 'hex'))
  const inside = parseXaiGrpcCredits(bytes, { now: NOW })
  assert.equal(inside.usedPercent, 0)
  assert.equal(inside.implicitZero, true)
  assert.equal(inside.kind, 'weekly')
  assert.equal(inside.periodEnd, Date.parse(PERIOD.end))

  const outside = parseXaiGrpcCredits(bytes, { now: Date.parse('2026-12-23T00:00:00Z') })
  assert.equal(outside.usedPercent, undefined)
  assert.equal(outside.implicitZero, false)

  assert.equal(parseXaiGrpcCredits(bytes, { now: NOW, headerStatus: '3' }), undefined)
  assert.equal(parseXaiGrpcCredits(bytes.subarray(0, bytes.length - 5), { now: NOW }), undefined)
})

/** 给适配器造一个按 URL 分流的假 fetch。 */
function fakeFetch(restBody, restStatus = 200, grpcBytes = Buffer.from(REAL_GRPC_EMPTY_USAGE_HEX, 'hex')) {
  const requests = []
  const impl = async (url, init) => {
    requests.push({ url: String(url), method: init?.method, hasAuth: typeof init?.headers?.authorization === 'string' })
    if (String(url).includes('cli-chat-proxy.grok.com')) {
      return new Response(JSON.stringify(restBody), { status: restStatus, headers: { 'content-type': 'application/json' } })
    }
    return new Response(grpcBytes, { status: 200, headers: { 'grpc-status': '0', 'content-type': 'application/grpc-web+proto' } })
  }
  return { impl, requests }
}

test('xaiUsageAdapter.query: explicit REST percent returns a weekly window without gRPC', async () => {
  const fake = fakeFetch({ config: { creditUsagePercent: 42, currentPeriod: PERIOD } })
  mock.method(Date, 'now', () => NOW)
  try {
    const result = await xaiUsageAdapter.query({
      credential: 'tok', baseUrl: xaiUsageAdapter.defaultBaseUrl, timeoutMs: 20000, fetchImpl: fake.impl,
    })
    assert.equal(result.windows.length, 1)
    assert.equal(result.windows[0].percentUsed, 42)
    assert.equal(result.windows[0].percentRemaining, 58)
    assert.equal(result.windows[0].resetsAt, Date.parse(PERIOD.end))
    assert.equal(result.windows[0].status, 'ok')
    assert.equal(fake.requests.length, 1)
    assert.equal(fake.requests[0].hasAuth, true)
  } finally {
    mock.restoreAll()
  }
})

test('xaiUsageAdapter.query: period-only REST is verified by gRPC-web and marks the implicit 0', async () => {
  const fake = fakeFetch({ config: { currentPeriod: PERIOD } })
  mock.method(Date, 'now', () => NOW)
  try {
    const result = await xaiUsageAdapter.query({
      credential: 'tok', baseUrl: xaiUsageAdapter.defaultBaseUrl, timeoutMs: 20000, fetchImpl: fake.impl,
    })
    assert.equal(result.windows.length, 1)
    assert.equal(result.windows[0].percentUsed, 0)
    assert.equal(result.windows[0].percentRemaining, 100)
    assert.equal(result.windows[0].startsAt, Date.parse(PERIOD.start))
    assert.match(result.note ?? '', /未显式返回用量百分比/)
    assert.equal(fake.requests.length, 2)
  } finally {
    mock.restoreAll()
  }
})

test('xaiUsageAdapter.query: HTTP 401 is auth, and a period mismatch refuses to turn into 0%', async () => {
  const unauthorized = fakeFetch({}, 401)
  mock.method(Date, 'now', () => NOW)
  try {
    await assert.rejects(
      () => xaiUsageAdapter.query({ credential: 'tok', baseUrl: xaiUsageAdapter.defaultBaseUrl, timeoutMs: 20000, fetchImpl: unauthorized.impl }),
      (error) => error instanceof AccountQueryError && error.kind === 'auth' && error.status === 401,
    )
  } finally {
    mock.restoreAll()
  }

  const mismatch = fakeFetch({ config: { currentPeriod: { ...PERIOD, end: '2026-12-30T15:19:54.213+00:00' } } })
  mock.method(Date, 'now', () => NOW)
  try {
    await assert.rejects(
      () => xaiUsageAdapter.query({ credential: 'tok', baseUrl: xaiUsageAdapter.defaultBaseUrl, timeoutMs: 20000, fetchImpl: mismatch.impl }),
      (error) => error instanceof AccountQueryError && error.kind === 'malformed' && /周期不一致/.test(error.message),
    )
  } finally {
    mock.restoreAll()
  }
})
