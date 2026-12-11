import assert from 'node:assert/strict'
import test from 'node:test'
import { STATS_OUTPUT, statsPayload } from '../lib/schemas.js'

test('stats payload only uses keys declared by its output schema', () => {
  const payload = statsPayload({
    base: {
      total: 3,
      confirmed: 2,
      draft: 1,
      archived: 0,
      deprecated: 0,
      tombstones: 1,
      lastGc: 123,
      file: 'C:\\data\\records.json',
    },
    indexChars: 10,
    projectKey: 'C:\\work',
    llm: { calls: 2, inputTokens: 5, outputTokens: 6, costUsd: 0.02 },
    aiEnabled: true,
  })
  for (const key of Object.keys(payload)) {
    assert.ok(key in STATS_OUTPUT.properties, `undeclared payload key: ${key}`)
  }
  for (const [key, property] of Object.entries(STATS_OUTPUT.properties)) {
    if (property.required === true) assert.ok(key in payload, `missing required key: ${key}`)
  }
  assert.equal(payload.lastGc, 123)
  assert.equal(payload.llmCalls, 2)
  assert.equal(payload.llmCostUsd, 0.02)
})

test('stats payload defaults a missing lastGc instead of omitting it', () => {
  const payload = statsPayload({
    base: { total: 0, confirmed: 0, draft: 0, archived: 0 },
    indexChars: 0,
    projectKey: '',
    llm: {},
  })
  assert.equal(payload.lastGc, 0)
  assert.equal(payload.aiEnabled, false)
  assert.equal(payload.llmCalls, 0)
})