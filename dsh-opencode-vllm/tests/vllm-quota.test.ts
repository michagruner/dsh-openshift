import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../src/config.ts'
import { createUsageReader, normalizeUsage } from '../src/usage.ts'

test('normalizes additive request/token metrics and keeps the worst legacy percent', () => {
  const report = normalizeUsage({
    usage: {
      rolling: {
        percent: 75,
        resetsAt: '2026-11-29T22:00:00Z',
        status: 'active',
        requests: { used: 500, limit: 1000, remaining: 500, percent: 50 },
        tokens: { used: 700000, reserved: 50000, limit: 1000000, remaining: 250000, percent: 75 },
      },
    },
  })
  const window = report.windows.fiveHour
  assert.equal(window?.percentUsed, 75)
  assert.equal(window?.requests?.remaining, 500)
  assert.equal(window?.tokens?.reserved, 50000)
  assert.equal(window?.tokens?.percent, 75)
})

test('keeps zero-limit dimensions as unlimited', () => {
  const report = normalizeUsage({
    usage: { rolling: {
      requests: { used: 4, limit: 10 },
      tokens: { used: 100, reserved: 20, limit: 0 },
    } },
  })
  assert.equal(report.windows.fiveHour?.tokens?.unlimited, true)
  assert.equal(report.windows.fiveHour?.tokens?.percent, 0)
  assert.equal(report.windows.fiveHour?.tokens?.reserved, 20)
  assert.equal(report.windows.fiveHour?.percentUsed, 40)
})

test('derives a legacy percent from metrics when the endpoint omits it', () => {
  const report = normalizeUsage({
    usage: {
      weekly: {
        requests: { used: 90, limit: 100 },
        tokens: { used: 20, limit: 100 },
      },
    },
  })
  assert.equal(report.windows.weekly?.percentUsed, 90)
  assert.equal(report.windows.weekly?.requests?.percent, 90)
  assert.equal(report.windows.weekly?.requests?.remaining, 10)
})

test('coalesces concurrent quota reads and honors usageRefreshMs', async () => {
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const fetchImpl = (async () => {
    calls += 1
    await gate
    return new Response(JSON.stringify({ usage: { rolling: { percent: 10 } } }), { status: 200 })
  }) as typeof fetch
  const config = resolveConfig({ usageUrl: 'http://127.0.0.1/usage', usageRefreshMs: 30_000 })
  const reader = createUsageReader(() => config, async () => ({ key: 'k', source: 'test' }), fetchImpl)
  const first = reader('opencode-go')
  const second = reader('opencode-go')
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(calls, 1)
  assert.equal(a, b)
  assert.equal(config.usageRefreshMs, 30_000)
})

test('clamps usage refresh to the supported range', () => {
  assert.equal(resolveConfig({ usageRefreshMs: 1 }).usageRefreshMs, 5_000)
  assert.equal(resolveConfig({ usageRefreshMs: 999_999 }).usageRefreshMs, 300_000)
})
