import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { applyPlan, backupStore, clustersOf, normalizeDates, planGc, sealToFile, shouldAutoRun, similarity } from '../lib/gc.js'
import { Store } from '../lib/store.js'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

async function freshStore(records = []) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-gc-'))
  const store = new Store({ dir })
  await store.load()
  for (const record of records) store.add(record)
  return { store, dir }
}

function rec(patch) {
  return {
    title: 't',
    body: 'b',
    status: 'confirmed',
    projectKey: '/repo/a',
    ...patch,
  }
}

test('similarity and date normalization', () => {
  assert.ok(similarity('改完 profile 必须重启', '改完 profile 必须重启！') > 0.8)
  const out = normalizeDates('昨天改的，上周部署', NOW)
  assert.ok(!out.includes('昨天'))
  assert.ok(!out.includes('上周'))
  assert.match(out, /\d{4}-\d{2}-\d{2}/)
})

test('clusters stay inside one scope and project', () => {
  const records = [
    rec({ id: 'a', title: 'pnpm 11 要补 allowBuilds', body: '装原生依赖前要在 pnpm-workspace.yaml 里补 allowBuilds' }),
    rec({ id: 'b', title: 'pnpm 11 要补 allowBuilds！', body: '装原生依赖前要在 pnpm-workspace.yaml 里补 allowBuilds' }),
    rec({ id: 'c', title: 'pnpm 11 要补 allowBuilds', body: '装原生依赖前要在 pnpm-workspace.yaml 里补 allowBuilds', projectKey: '/repo/b' }),
  ]
  const clusters = clustersOf(records)
  assert.equal(clusters.length, 1)
  assert.equal(clusters[0].length, 2)
})

test('a shared title with different bodies is not merged', () => {
  const records = [
    rec({ id: 'a', title: '改完要重启', body: '改 desktop profile 后必须重启宿主进程' }),
    rec({ id: 'b', title: '改完要重启', body: 'GBK 文件必须先判编码再导入，别直接按 UTF-8 读' }),
  ]
  assert.equal(clustersOf(records).length, 0)
})

test('the merge survivor is the record with more evidence', async () => {
  const { store } = await freshStore([
    rec({ title: 'pnpm 11 要补 allowBuilds', body: 'same body text', confidence: 0.95, evidence: { sessionId: 's1' } }),
    rec({ title: 'pnpm 11 要补 allowBuilds!', body: 'same body text', confidence: 0.4, recurrence: 3, evidence: { sessionId: 's2', quote: 'x'.repeat(120) } }),
  ])
  const plan = planGc({ records: store.all(), now: NOW })
  assert.equal(plan.counts.merge, 1)
  applyPlan(store, plan, NOW)
  const deprecated = store.all().find((record) => record.status === 'deprecated')
  const kept = store.byId(deprecated.supersedes)
  assert.equal(kept.recurrence, 4)
})

test('merge plan keeps the higher-scoring record and deprecates the other', async () => {
  const { store } = await freshStore([
    rec({ title: 'pnpm 11 要补 allowBuilds', confidence: 0.9 }),
    rec({ title: 'pnpm 11 要补 allowBuilds！', confidence: 0.5 }),
  ])
  const plan = planGc({ records: store.all(), now: NOW })
  assert.equal(plan.counts.merge, 1)
  const applied = applyPlan(store, plan, NOW)
  assert.equal(applied.merge, 1)
  const statuses = store.all().map((record) => record.status).sort()
  assert.deepEqual(statuses, ['confirmed', 'deprecated'])
  const deprecated = store.all().find((record) => record.status === 'deprecated')
  assert.ok(deprecated.supersedes !== undefined)
})

test('a stale low-confidence confirmed record is archived, never deleted', async () => {
  const { store } = await freshStore([
    rec({ title: 'old fact', confidence: 0.1, updatedAt: NOW - 200 * DAY, lastUsedAt: NOW - 200 * DAY }),
  ])
  const plan = planGc({ records: store.all(), now: NOW })
  assert.equal(plan.counts.archive, 1)
  applyPlan(store, plan, NOW)
  assert.equal(store.all().length, 1)
  assert.equal(store.all()[0].status, 'archived')
})

test('an expired draft is tombstoned with an audit hash', async () => {
  const { store } = await freshStore([
    rec({ status: 'draft', title: 'draft lesson', recurrence: 1, updatedAt: NOW - 60 * DAY }),
  ])
  const plan = planGc({ records: store.all(), now: NOW })
  assert.equal(plan.counts.tombstone, 1)
  applyPlan(store, plan, NOW)
  assert.equal(store.all().length, 0)
  assert.equal(store.state.tombstones.length, 1)
  assert.ok(store.state.tombstones[0].hash.length > 0)
})

test('one run never touches more than 15% of the store', async () => {
  const records = []
  for (let index = 0; index < 40; index += 1) {
    records.push(rec({ status: 'draft', title: `draft ${index}`, recurrence: 1, updatedAt: NOW - 60 * DAY }))
  }
  const { store } = await freshStore(records)
  const plan = planGc({ records: store.all(), now: NOW })
  assert.equal(plan.cap, 6)
  assert.equal(plan.actions.length, 6)
  assert.equal(plan.truncated, true)
})

test('records archived over a year are sealed to a markdown file and replaced by one pointer row', async () => {
  const { store, dir } = await freshStore([
    rec({ status: 'archived', title: 'old archived', body: 'the full body', updatedAt: NOW - 400 * DAY }),
  ])
  const plan = planGc({ records: store.all(), now: NOW })
  assert.equal(plan.counts.seal, 1)
  const written = await sealToFile({ store, dir, plan, now: NOW })
  assert.equal(written.length, 1)
  const file = await readFile(written[0].file, 'utf8')
  assert.ok(file.includes('the full body'))
  assert.ok(file.includes('## fact'))
  assert.equal(store.all().length, 1)
  const pointer = store.all()[0]
  assert.equal(pointer.kind, 'reference')
  assert.ok(pointer.body.includes('已封存至'))
  assert.ok(pointer.title.includes('归档'))
})

test('auto GC needs a week, five sessions, and pressure or size', () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    at: NOW - 1000 * (index + 1),
    event: 'inject',
    sessionId: `s${index}`,
    chars: 900,
  }))
  assert.equal(shouldAutoRun({ records: [], events, lastGc: NOW - DAY, now: NOW }).due, false)
  assert.equal(shouldAutoRun({ records: [], events: events.slice(0, 4), lastGc: 0, now: NOW }).due, false)
  assert.equal(
    shouldAutoRun({ records: [], events, lastGc: 0, now: NOW, budgetChars: 1000, latestChars: 900 }).due,
    true,
  )
  assert.equal(
    shouldAutoRun({ records: [], events, lastGc: 0, now: NOW, budgetChars: 1800, latestChars: 100 }).due,
    false,
  )
  const big = Array.from({ length: 201 }, (_, index) => rec({ id: `r${index}`, title: `t${index}` }))
  assert.equal(
    shouldAutoRun({ records: big, events, lastGc: 0, now: NOW, budgetChars: 1800, latestChars: 100 }).due,
    true,
  )
})

test('backupStore writes a timestamped copy', async () => {
  const { store, dir } = await freshStore([rec({ title: 'x' })])
  await store.save()
  const target = await backupStore(store.file, NOW)
  assert.ok(target !== undefined)
  const raw = await readFile(target, 'utf8')
  assert.ok(raw.includes('"records"'))
})

test('missing store file backs up as undefined instead of throwing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-gc-empty-'))
  const missing = path.join(dir, 'nope.json')
  assert.equal(await backupStore(missing, NOW), undefined)
  await writeFile(path.join(dir, 'keep.txt'), 'x', 'utf8')
})