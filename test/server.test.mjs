import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPanelHandler } from '../lib/server.js'
import { Store } from '../lib/store.js'
import { renderIndex } from '../lib/render.js'

const NOW = 1_800_000_000_000

async function setup({ allowed = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-server-'))
  const store = new Store({ dir })
  await store.load()
  store.add({ title: '记住的事', body: '正文', status: 'draft', projectKey: '/repo/a' })
  const config = {
    maxIndexChars: 1400,
    maxUserChars: 400,
    maxBodyChars: 400,
    autoCapture: true,
    pushOnFailure: true,
    promptHint: true,
    projectCap: 300,
    userCap: 100,
    storeDir: dir,
    ai: {
      enabled: false,
      auto: true,
      provider: '',
      model: '',
      minRecurrence: 2,
      maxCallsPerDay: 30,
      maxTokensPerDay: 200_000,
      price: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07 },
    },
  }
  const handler = createPanelHandler({
    store,
    config,
    indexForPanel: () => renderIndex({ records: store.all(), projectKey: '/repo/a', maxProjectChars: 1400, maxUserChars: 400 }),
    persistConfig: async () => {},
    report: async () => path.join(dir, 'report.html'),
    isAllowed: () => allowed,
    dir,
    auditFile: path.join(dir, 'audit.jsonl'),
    now: () => NOW,
  })
  return { store, handler, dir, config }
}

function req(method, url, body) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  stream.method = method
  stream.url = url
  stream.headers = {
    'content-type': 'application/json',
    'x-dshmem': 'panel',
    host: '127.0.0.1:1234',
  }
  return stream
}

function res() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(chunk) {
      this.body = chunk === undefined ? '' : chunk.toString()
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

test('an unauthenticated request is refused before reading anything', async () => {
  const { handler, store } = await setup({ allowed: false })
  const response = res()
  await handler(req('GET', '/memory-panel/state'), response)
  assert.equal(response.statusCode, 403)
  assert.equal(response.json().ok, false)
  assert.equal(store.all().length, 1)
})

test('state returns records, config and index', async () => {
  const { handler } = await setup()
  const response = res()
  await handler(req('GET', '/memory-panel/state'), response)
  assert.equal(response.statusCode, 200)
  const data = response.json().data
  assert.equal(data.records.length, 1)
  assert.equal(data.stats.draft, 1)
  assert.equal(data.config.autoCapture, true)
  assert.ok(typeof data.index.chars === 'number')
  assert.equal(data.metrics.activity.daily.length, 14)
  assert.equal(data.metrics.llm.daily.length, 14)
  assert.ok(Array.isArray(data.llmRecent))
  assert.equal(data.kindCounts.fact, 1)
  assert.equal(data.config.aiEnabled, false)
})

test('the panel can turn AI postmortems on without a restart', async () => {
  const { handler } = await setup()
  const response = res()
  await handler(req('POST', '/memory-panel/action', JSON.stringify({ type: 'setConfig', patch: { aiEnabled: true, aiMinRecurrence: 3 } })), response)
  assert.equal(response.statusCode, 200)
  const data = response.json().data
  assert.equal(data.state.config.aiEnabled, true)
  assert.equal(data.state.config.aiMinRecurrence, 3)
})

test('confirm action updates the record and returns fresh state', async () => {
  const { handler, store } = await setup()
  const id = store.all()[0].id
  const response = res()
  await handler(req('POST', '/memory-panel/action', JSON.stringify({ type: 'confirm', id })), response)
  assert.equal(response.statusCode, 200)
  const data = response.json().data
  assert.equal(data.result.changed, true)
  assert.equal(store.byId(id).status, 'confirmed')
  assert.equal(data.state.stats.confirmed, 1)
})

test('unknown action and unknown id fail with 400', async () => {
  const { handler } = await setup()
  const bad = res()
  await handler(req('POST', '/memory-panel/action', JSON.stringify({ type: 'explode' })), bad)
  assert.equal(bad.statusCode, 400)
  const missing = res()
  await handler(req('POST', '/memory-panel/action', JSON.stringify({ type: 'confirm', id: 'nope' })), missing)
  assert.equal(missing.statusCode, 400)
})

test('oversized bodies are rejected with 413', async () => {
  const { handler } = await setup()
  const response = res()
  await handler(req('POST', '/memory-panel/action', 'x'.repeat(300 * 1024)), response)
  assert.equal(response.statusCode, 413)
})

test('invalid json is a 400 and unknown routes are 404', async () => {
  const { handler } = await setup()
  const bad = res()
  await handler(req('POST', '/memory-panel/action', '{oops'), bad)
  assert.equal(bad.statusCode, 400)
  const missing = res()
  await handler(req('GET', '/memory-panel/nope'), missing)
  assert.equal(missing.statusCode, 404)
})

test('a write without the custom header is refused (CSRF guard)', async () => {
  const { handler, store } = await setup()
  const stream = req('POST', '/memory-panel/action', JSON.stringify({ type: 'confirm', id: store.all()[0].id }))
  delete stream.headers['x-dshmem']
  const response = res()
  await handler(stream, response)
  assert.equal(response.statusCode, 403)
  assert.equal(store.all()[0].status, 'draft')
})

test('a foreign Origin does not block a marked write (marker is the defense)', async () => {
  const { handler, store } = await setup()
  const stream = req('POST', '/memory-panel/action', JSON.stringify({ type: 'confirm', id: store.all()[0].id }))
  stream.headers.origin = 'http://evil.example'
  const response = res()
  await handler(stream, response)
  assert.equal(response.statusCode, 200)
  assert.equal(store.all()[0].status, 'confirmed')
})

test('state supports keyword, status and pagination', async () => {
  const { handler, store } = await setup()
  store.add({ title: '第二条', body: '正文二', status: 'confirmed', projectKey: '/repo/a' })
  const response = res()
  await handler(req('GET', '/memory-panel/state?q=%E8%AE%B0%E4%BD%8F&status=draft&offset=0&limit=1'), response)
  assert.equal(response.statusCode, 200)
  const data = response.json().data
  assert.equal(data.page.total, 1)
  assert.equal(data.records.length, 1)
  assert.equal(data.page.status, 'draft')
})

test('gc plan is dry and gc run applies', async () => {
  const { handler, store } = await setup()
  const draftId = store.all()[0].id
  store.update(draftId, { updatedAt: NOW - 60 * 86_400_000 })

  const planned = res()
  await handler(req('POST', '/memory-panel/gc/plan', '{}'), planned)
  assert.equal(planned.statusCode, 200)
  assert.equal(planned.json().data.dryRun, true)
  assert.equal(store.all().length, 1)

  const ran = res()
  await handler(req('POST', '/memory-panel/gc/run', '{}'), ran)
  assert.equal(ran.statusCode, 200)
  assert.equal(ran.json().data.report.dryRun, false)
  assert.equal(store.all().length, 0)
})