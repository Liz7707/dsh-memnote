import assert from 'node:assert/strict'
import test from 'node:test'
import { shouldAutoRun } from '../lib/gc.js'

test('a volume burst schedules GC before the weekly window', () => {
  const now = Date.now()
  const decision = shouldAutoRun({
    records: [],
    events: [],
    lastGc: now - 1000,
    now,
    budgetChars: 800,
    latestChars: 100,
    recordsSinceGc: 40,
  })
  assert.equal(decision.due, true)
  assert.equal(decision.reason, 'volume')
})

test('a quiet store still waits for the weekly window', () => {
  const now = Date.now()
  const decision = shouldAutoRun({
    records: [],
    events: [],
    lastGc: now - 1000,
    now,
    budgetChars: 800,
    latestChars: 100,
    recordsSinceGc: 39,
  })
  assert.equal(decision.due, false)
  assert.equal(decision.reason, 'too-soon')
})