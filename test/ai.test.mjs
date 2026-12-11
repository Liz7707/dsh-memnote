import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSummaryPrompt, parseSummary, summarizeRecord } from '../lib/ai.js'

function fakeCtx(chunks) {
  return {
    llm: {
      stream: async function* stream() {
        for (const chunk of chunks) yield chunk
      },
    },
  }
}

const record = {
  fingerprint: 'deadbeefdeadbeef',
  recurrence: 2,
  failedCall: 'npm run buid',
  successCall: 'npm run build',
  evidence: { tool: 'pwsh', quote: 'npm ERR! Missing script: "buid" [exit code: 1]' },
  route: { provider: 'deepseek', model: 'flash' },
}

const config = {
  ai: {
    provider: '',
    model: '',
    timeoutMs: 5000,
    maxOutputTokens: 200,
    price: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07 },
  },
}

test('buildSummaryPrompt includes the failed and successful calls', () => {
  const { system, user } = buildSummaryPrompt(record)
  assert.ok(system.includes('JSON'))
  assert.ok(user.includes('npm run buid'))
  assert.ok(user.includes('npm run build'))
  assert.ok(user.includes('pwsh'))
})

test('parseSummary accepts fenced JSON and clamps confidence', () => {
  const parsed = parseSummary('```json\n{"cause":"拼错脚本名","fix":"用 npm run build","confidence":1.7}\n```')
  assert.equal(parsed.cause, '拼错脚本名')
  assert.equal(parsed.fix, '用 npm run build')
  assert.equal(parsed.confidence, 1)
  assert.equal(parseSummary('not json'), null)
})

test('summarizeRecord returns cause/fix and usage from the stream', async () => {
  const ctx = fakeCtx([
    { type: 'text-delta', text: '{"cause":"拼错脚本名","fix":"用 npm run build","confidence":0.9}' },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = await summarizeRecord({ ctx, record, config })
  assert.equal(result.ok, true)
  assert.equal(result.cause, '拼错脚本名')
  assert.equal(result.usage.inputTokens, 100)
  assert.ok(result.costUsd > 0)
  assert.equal(result.model, 'flash')
})

test('summarizeRecord reports no route without calling the model', async () => {
  const result = await summarizeRecord({
    ctx: fakeCtx([]),
    record: { ...record, route: undefined },
    config,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'no-route')
})

test('summarizeRecord fails closed on a terminal error', async () => {
  const result = await summarizeRecord({
    ctx: fakeCtx([{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]),
    record,
    config,
  })
  assert.equal(result.ok, false)
  assert.ok(result.error.includes('boom'))
})

test('summarizeRecord refuses secret-like input', async () => {
  const result = await summarizeRecord({
    ctx: fakeCtx([]),
    record: { ...record, evidence: { tool: 'pwsh', quote: 'token sk-abcdefghijklmnopqrstuvwx' } },
    config,
  })
  assert.equal(result.error, 'secret')
})