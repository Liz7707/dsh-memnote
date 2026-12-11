import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { renderIndex } from '../lib/render.js'
import { Store, projectKeyOfSync } from '../lib/store.js'

async function freshStore(options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-test-'))
  const store = new Store({ dir, ...options })
  await store.load()
  return { store, dir }
}

function addRecord(store, patch) {
  return store.add({
    title: 't',
    body: 'b',
    status: 'confirmed',
    projectKey: '/repo/a',
    ...patch,
  })
}

test('store round-trips through disk', async () => {
  const { store, dir } = await freshStore()
  const record = addRecord(store, { title: 'pnpm 11 要补 allowBuilds', kind: 'fact' })
  assert.equal('usedCount' in record, false)
  assert.equal('lastUsedAt' in record, false)
  await store.save()
  const reloaded = new Store({ dir })
  await reloaded.load()
  assert.equal(reloaded.all().length, 1)
  assert.equal(reloaded.byId(record.id)?.title, 'pnpm 11 要补 allowBuilds')
})

test('legacy usage counters are stripped when an old store loads', async () => {
  const { store, dir } = await freshStore()
  const record = addRecord(store, { title: '旧记录' })
  record.usedCount = 7
  record.lastUsedAt = Date.now()
  await store.save()
  const reloaded = new Store({ dir })
  await reloaded.load()
  const loaded = reloaded.byId(record.id)
  assert.equal('usedCount' in loaded, false)
  assert.equal('lastUsedAt' in loaded, false)
})

test('renderIndex isolates projects and splits user scope', async () => {
  const { store } = await freshStore()
  addRecord(store, { title: 'A 项目约定', projectKey: '/repo/a' })
  addRecord(store, { title: 'B 项目约定', projectKey: '/repo/b' })
  addRecord(store, { title: '用户偏好', scope: 'user', kind: 'preference', projectKey: undefined })

  const text = renderIndex({ records: store.all(), projectKey: '/repo/a', maxProjectChars: 800, maxUserChars: 400 }).text
  assert.ok(text.includes('A 项目约定'))
  assert.ok(!text.includes('B 项目约定'))
  assert.ok(text.includes('用户偏好'))
  assert.ok(text.includes('dshmem_search'))
})

test('renderIndex returns empty text when nothing is confirmed', async () => {
  const { store } = await freshStore()
  addRecord(store, { title: '草稿', status: 'draft' })
  assert.equal(renderIndex({ records: store.all(), projectKey: '/repo/a', maxProjectChars: 800, maxUserChars: 400 }).text, '')
})

test('index budget cuts lines and reports the remainder', async () => {
  const { store } = await freshStore()
  for (let index = 0; index < 10; index += 1) {
    addRecord(store, { title: `记忆条目 ${index} 号`, oneLiner: 'x'.repeat(40) })
  }
  const rendered = renderIndex({ records: store.all(), projectKey: '/repo/a', maxProjectChars: 120, maxUserChars: 0 })
  assert.ok(rendered.ids.length < 10)
  assert.ok(rendered.text.includes('未展示'))
})

test('cap enforcement archives the lowest-scoring record', async () => {
  const { store } = await freshStore({ projectCap: 10 })
  for (let index = 0; index < 12; index += 1) {
    addRecord(store, { title: `条目 ${index}`, confidence: index === 0 ? 0.05 : 0.9 })
  }
  const archived = store.enforceCaps()
  assert.equal(archived.length, 2)
  assert.equal(store.all().filter((item) => item.status === 'archived').length, 2)
  assert.equal(store.all().find((item) => item.title === '条目 0')?.status, 'archived')
})

test('tombstone destroys the body but keeps an audit hash', async () => {
  const { store, dir } = await freshStore()
  const record = addRecord(store, { title: '秘密', body: 'the secret body' })
  assert.equal(store.tombstone(record.id, 'secret'), true)
  assert.equal(store.byId(record.id), undefined)
  const raw = await readFile(path.join(dir, 'records.json'), 'utf8').catch(() => '')
  const state = raw.length === 0 ? store.state : JSON.parse(raw)
  assert.equal(state.tombstones.length, 1)
  assert.ok(!JSON.stringify(state.tombstones).includes('the secret body'))
})

test('corrupt store starts empty instead of throwing', async () => {
  const { store, dir } = await freshStore()
  await store.save()
  const broken = new Store({ dir })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(path.join(dir, 'records.json'), '{not json', 'utf8')
  await broken.load()
  assert.deepEqual(broken.all(), [])
})

test('projectKeyOfSync finds the git root or falls back to cwd', () => {
  const key = projectKeyOfSync(process.cwd())
  assert.equal(typeof key, 'string')
  assert.ok(path.isAbsolute(key))
})

test('two stores sharing one file merge instead of overwriting', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-merge-'))
  const first = new Store({ dir })
  await first.load()
  const second = new Store({ dir })
  await second.load()

  first.add({ title: 'from first', body: 'a', status: 'confirmed', projectKey: '/repo/a' })
  await first.save()

  second.add({ title: 'from second', body: 'b', status: 'confirmed', projectKey: '/repo/a' })
  await second.save()

  const third = new Store({ dir })
  await third.load()
  const titles = third.all().map((record) => record.title).sort()
  assert.deepEqual(titles, ['from first', 'from second'])
})

test('a tombstone wins over a stale copy from another store', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-merge-'))
  const first = new Store({ dir })
  await first.load()
  const record = first.add({ title: 'keep me out', body: 'x', status: 'confirmed', projectKey: '/repo/a' })
  await first.save()

  const stale = new Store({ dir })
  await stale.load()
  first.tombstone(record.id, 'wrong')
  await first.save()

  stale.add({ title: 'another', body: 'y', status: 'confirmed', projectKey: '/repo/a' })
  await stale.save()

  const third = new Store({ dir })
  await third.load()
  assert.equal(third.byId(record.id), undefined)
  assert.equal(third.all().length, 1)
})