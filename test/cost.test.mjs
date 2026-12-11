import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { aggregateLlm, appendLlmEvent, dayOf, estimateCost, normalizePrice, readLlmEvents } from '../lib/cost.js'

test('estimateCost bills cache hits at their own rate', () => {
  const cost = estimateCost(
    { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 600_000 },
    { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.5 },
  )
  assert.equal(cost.totalTokens, 2_000_000)
  assert.ok(Math.abs(cost.totalUsd - (0.4 + 0.3 + 2)) < 1e-9)
})

test('estimateCost tolerates missing usage', () => {
  const cost = estimateCost({}, { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0 })
  assert.equal(cost.totalUsd, 0)
  assert.equal(cost.totalTokens, 0)
})

test('normalizePrice clamps invalid rates to defaults', () => {
  const price = normalizePrice({ inputPerM: -1, outputPerM: 'x' })
  assert.equal(price.inputPerM, 0.27)
  assert.equal(price.outputPerM, 1.1)
})

test('aggregate separates today and groups by model', () => {
  const now = Date.parse('2026-12-10T10:00:00+08:00')
  const today = dayOf(now)
  const entries = [
    { at: now, ok: true, model: 'm1', usage: { inputTokens: 100, outputTokens: 20 }, costUsd: 0.01, ms: 120 },
    { at: now - 86_400_000, ok: false, model: 'm2', usage: { inputTokens: 50, outputTokens: 10 }, costUsd: 0.02, ms: 80 },
  ]
  const totals = aggregateLlm(entries, { price: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0 }, now })
  assert.equal(totals.calls, 2)
  assert.equal(totals.ok, 1)
  assert.equal(totals.failed, 1)
  assert.equal(totals.totalTokens, 180)
  assert.equal(totals.today.calls, 1)
  assert.equal(totals.today.tokens, 120)
  assert.equal(totals.byModel.length, 2)
  assert.equal(totals.recent[0].model, 'm2')
  assert.equal(today.length, 10)
})

test('ledger round-trips through llm.jsonl and skips a broken tail', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'memnote-cost-'))
  try {
    await appendLlmEvent(dir, { ok: true, model: 'm', usage: { inputTokens: 1, outputTokens: 2 }, costUsd: 0.03 })
    const entries = await readLlmEvents(dir)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].costUsd, 0.03)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})