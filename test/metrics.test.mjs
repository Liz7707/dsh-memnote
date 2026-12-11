import assert from 'node:assert/strict'
import test from 'node:test'
import { computeMetrics, duplicatePairs, similarity, titleKey } from '../lib/metrics.js'
import { renderReport } from '../lib/report.js'

const T0 = 1_800_000_000_000

function record(overrides) {
  return {
    id: 'r1',
    kind: 'lesson',
    status: 'confirmed',
    title: 'pnpm 11 要补 allowBuilds',
    oneLiner: '',
    recurrence: 1,
    updatedAt: T0,
    ...overrides,
  }
}

test('metrics count injections, cost, and pressure', () => {
  const metrics = computeMetrics({
    records: [record()],
    events: [
      { at: T0, event: 'inject', sessionId: 's1', ids: ['r1'], chars: 200 },
      { at: T0 + 1000, event: 'inject', sessionId: 's2', ids: ['r1'], chars: 400 },
    ],
    budgetChars: 1800,
    now: T0 + 2000,
  })
  assert.equal(metrics.cost.injections, 2)
  assert.equal(metrics.cost.sessions, 2)
  assert.equal(metrics.cost.totalChars, 600)
  assert.equal(metrics.cost.avgChars, 300)
  assert.equal(metrics.cost.latestChars, 400)
  assert.ok(Math.abs(metrics.cost.pressure - 400 / 1800) < 1e-9)
})

test('push efficacy is false when the same fingerprint recurs within 30 minutes', () => {
  const events = [
    { at: T0, event: 'capture-failure', tool: 'pwsh', id: 'r1', fingerprint: 'f1' },
    { at: T0 + 1000, event: 'push', id: 'r1', tool: 'pwsh' },
    { at: T0 + 2000, event: 'capture-failure', tool: 'pwsh', id: 'r1', fingerprint: 'f1' },
  ]
  const metrics = computeMetrics({ records: [record()], events, now: T0 + 3000 })
  assert.equal(metrics.push.count, 1)
  assert.equal(metrics.push.effective, 0)
  assert.equal(metrics.push.efficacy, 0)
  assert.equal(metrics.push.recurrence[0].count, 1)
})

test('push efficacy is true when the failure stops recurring', () => {
  const events = [
    { at: T0, event: 'capture-failure', tool: 'edit', id: 'r1', fingerprint: 'f2' },
    { at: T0 + 1000, event: 'push', id: 'r1' },
  ]
  const metrics = computeMetrics({ records: [record()], events, now: T0 + 2000 })
  assert.equal(metrics.push.effective, 1)
  assert.equal(metrics.push.efficacy, 1)
})

test('duplicate titles are detected as repeated instructions', () => {
  const a = record({ id: 'a', title: '改完 desktop profile 必须重启 DSH' })
  const b = record({ id: 'b', title: '改完 desktop profile 必须重启 DSH！' })
  assert.ok(similarity(titleKey(a.title), titleKey(b.title)) >= 0.8)
  assert.equal(duplicatePairs([a, b]).length, 1)
  assert.equal(duplicatePairs([a, record({ id: 'c', title: 'GBK 文件要按编码判定' })]).length, 0)
})

test('timeline buckets events by day and skips older ones', () => {
  const day = 86_400_000
  const metrics = computeMetrics({
    records: [],
    events: [
      { at: T0, event: 'inject', sessionId: 's1', ids: [], chars: 10 },
      { at: T0 + day, event: 'capture-failure', tool: 'x', id: 'r', fingerprint: 'f' },
      { at: T0 - 40 * day, event: 'inject', sessionId: 'old', ids: [], chars: 10 },
    ],
    days: 14,
    now: T0 + 2 * day,
  })
  assert.equal(metrics.timeline.length, 2)
})

test('panel activity merges audit and AI ledger over 14 local days', () => {
  const now = Date.parse('2026-12-10T12:00:00+08:00')
  const yesterday = now - 86_400_000
  const metrics = computeMetrics({
    records: [],
    events: [
      { at: now, event: 'inject', sessionId: 's1', ids: [], chars: 100 },
      { at: now, event: 'capture-failure', tool: 'pwsh', id: 'r', fingerprint: 'f' },
      { at: yesterday, event: 'inject', sessionId: 's2', ids: [], chars: 100 },
    ],
    llmEvents: [
      { at: now, ok: true, model: 'm', usage: { inputTokens: 100, outputTokens: 20 }, costUsd: 0.01 },
      { at: yesterday, ok: true, model: 'm', usage: { inputTokens: 50, outputTokens: 10 }, costUsd: 0.02 },
    ],
    now,
    price: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0 },
  })
  assert.equal(metrics.activity.daily.length, 14)
  assert.equal(metrics.activity.today.injects, 1)
  assert.equal(metrics.activity.today.captures, 1)
  assert.equal(metrics.activity.yesterday.injects, 1)
  assert.equal(metrics.llm.today.calls, 1)
  assert.equal(metrics.llm.yesterday.calls, 1)
  assert.equal(metrics.llm.daily.length, 14)
  assert.ok(Math.abs(metrics.llm.delta.costPct - ((0.01 - 0.02) / 0.02)) < 1e-9)
  assert.equal(metrics.llm.recent.length, 2)
  assert.equal(metrics.llm.recent[0].at, now)
})

test('report renders escaping and the four sections', () => {
  const html = renderReport({
    metrics: computeMetrics({ records: [], events: [], now: T0 }),
    records: [record({ title: '<script>alert(1)</script>' })],
    storeFile: 'C:/x/records.json',
  })
  assert.ok(html.includes('记忆体检'))
  assert.ok(html.includes('注入成本'))
  assert.ok(html.includes('推送有效率'))
  assert.ok(html.includes('重复交代'))
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(html.includes('&lt;script&gt;'))
})

test('empty store renders without NaN', () => {
  const html = renderReport({
    metrics: computeMetrics({ records: [], events: [], now: T0 }),
    records: [],
  })
  assert.ok(!html.includes('NaN'))
  assert.ok(html.includes('还没有记忆'))
})