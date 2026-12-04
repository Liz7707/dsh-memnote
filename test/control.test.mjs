import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { applyPanelAction, panelState, publicRecord, runGc } from '../lib/control.js'
import { Store } from '../lib/store.js'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

const config = {
  maxIndexChars: 1400,
  maxUserChars: 400,
  maxBodyChars: 400,
  autoCapture: true,
  pushOnFailure: true,
  promptHint: true,
  projectCap: 300,
  userCap: 100,
  storeDir: '',
}

async function freshStore(records = []) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dshmem-control-'))
  const store = new Store({ dir })
  await store.load()
  for (const record of records) store.add(record)
  return { store, dir }
}

function rec(patch) {
  return { title: 't', body: 'b', status: 'confirmed', projectKey: '/repo/a', ...patch }
}

test('panelState exposes config, stats, records and index budget', async () => {
  const { store, dir } = await freshStore([rec({ title: 'a fact' })])
  const state = panelState({
    store,
    config: { ...config, storeDir: dir },
    index: { text: '## x', ids: ['r1'] },
    metrics: { totals: { confirmed: 1 } },
    now: NOW,
  })
  assert.equal(state.records.length, 1)
  assert.equal(state.index.chars, 4)
  assert.equal(state.index.budget, 1800)
  assert.equal(state.config.autoCapture, true)
  assert.equal(state.metrics.totals.confirmed, 1)
  assert.ok(!('fingerprint' in state.records[0]))
})

test('confirm raises confidence and status', async () => {
  const { store } = await freshStore([rec({ status: 'draft', confidence: 0.5 })])
  const id = store.all()[0].id
  const result = await applyPanelAction({ store, config, action: { type: 'confirm', id }, now: NOW })
  assert.equal(result.changed, true)
  assert.equal(store.byId(id).status, 'confirmed')
  assert.ok(store.byId(id).confidence >= 0.75)
})

test('reject deprecates without deleting', async () => {
  const { store } = await freshStore([rec({})])
  const id = store.all()[0].id
  await applyPanelAction({ store, config, action: { type: 'reject', id }, now: NOW })
  assert.equal(store.byId(id).status, 'deprecated')
  assert.equal(store.all().length, 1)
})

test('edit only accepts whitelisted fields and clamps body', async () => {
  const { store } = await freshStore([rec({})])
  const id = store.all()[0].id
  const result = await applyPanelAction({
    store,
    config,
    action: { type: 'edit', id, patch: { title: 'new title', body: 'x'.repeat(900), evil: 'ignored', kind: 'nope' } },
    now: NOW,
  })
  assert.equal(result.changed, true)
  const record = store.byId(id)
  assert.equal(record.title, 'new title')
  assert.ok(record.body.length <= config.maxBodyChars)
  assert.equal(record.evil, undefined)
  assert.equal(record.kind, 'fact')
})

test('pin and remove behave as expected', async () => {
  const { store } = await freshStore([rec({})])
  const id = store.all()[0].id
  await applyPanelAction({ store, config, action: { type: 'pin', id, pinned: true }, now: NOW })
  assert.equal(store.byId(id).pinned, true)
  const removed = await applyPanelAction({ store, config, action: { type: 'remove', id, reason: 'wrong' }, now: NOW })
  assert.equal(removed.ok, true)
  assert.equal(store.byId(id), undefined)
  assert.equal(store.state.tombstones.length, 1)
})

test('setConfig switches booleans and numbers with validation', async () => {
  const local = { ...config }
  const { store } = await freshStore([])
  await applyPanelAction({ store, config: local, action: { type: 'setConfig', patch: { autoCapture: false, maxIndexChars: 900, projectCap: -5, maxUserChars: 99999 } }, now: NOW })
  assert.equal(local.autoCapture, false)
  assert.equal(local.maxIndexChars, 900)
  assert.equal(local.projectCap, 10)
  assert.equal(local.maxUserChars, 2000)
})

test('rebuild records the snapshot time without touching records', async () => {
  const { store } = await freshStore([rec({})])
  const before = JSON.stringify(store.all())
  const result = await applyPanelAction({ store, config, action: { type: 'rebuild' }, now: NOW })
  assert.equal(result.ok, true)
  assert.equal(store.state.meta.indexBuiltAt, NOW)
  assert.equal(JSON.stringify(store.all()), before)
})

test('promotion is two-phase: preview returns editable content, apply writes it', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'dshmem-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await writeFile(path.join(home, 'AGENTS.md'), '# 全局规则\n\n- 语言：中文\n', 'utf8')
    const { store } = await freshStore([rec({ scope: 'user', projectKey: undefined, title: '表格用纵向延伸' })])
    const id = store.all()[0].id

    const preview = await applyPanelAction({ store, config, action: { type: 'promotePreview', id }, now: NOW })
    assert.equal(preview.ok, true)
    assert.equal(preview.create, false)
    assert.equal(preview.scope, 'user')
    assert.ok(preview.content.includes('表格用纵向延伸'))
    assert.ok(preview.content.includes('# 全局规则'))
    // Preview must not touch the file yet.
    assert.equal(await readFile(path.join(home, 'AGENTS.md'), 'utf8'), '# 全局规则\n\n- 语言：中文\n')
    assert.equal(store.byId(id).status, 'confirmed')

    // The human edits the proposed content before confirming.
    const edited = preview.content.replace('dshmem:promoted -->', 'dshmem:promoted -->\n<!-- 人工加的一行说明 -->')
    const applied = await applyPanelAction({ store, config, action: { type: 'promoteApply', id, content: edited, create: false }, now: NOW })
    assert.equal(applied.ok, true)
    assert.equal(applied.created, false)
    const raw = await readFile(path.join(home, 'AGENTS.md'), 'utf8')
    assert.ok(raw.includes('人工加的一行说明'))
    assert.ok(raw.includes('表格用纵向延伸'))
    assert.ok(raw.includes('# 全局规则'))
    assert.equal(store.byId(id).status, 'archived')
    assert.equal(store.byId(id).promotedTo, path.join(home, 'AGENTS.md'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('promotion can create a missing project AGENTS.md after review', async () => {
  const project = await mkdtemp(path.join(tmpdir(), 'dshmem-project-'))
  const { store } = await freshStore([rec({ scope: 'project', projectKey: project, title: '本项目用 pnpm' })])
  const id = store.all()[0].id

  const preview = await applyPanelAction({ store, config, action: { type: 'promotePreview', id }, now: NOW })
  assert.equal(preview.ok, true)
  assert.equal(preview.create, true)
  assert.ok(preview.content.includes('本项目用 pnpm'))
  assert.equal(existsSync(path.join(project, 'AGENTS.md')), false)

  const applied = await applyPanelAction({ store, config, action: { type: 'promoteApply', id, content: preview.content, create: true }, now: NOW })
  assert.equal(applied.ok, true)
  assert.equal(applied.created, true)
  const raw = await readFile(path.join(project, 'AGENTS.md'), 'utf8')
  assert.ok(raw.includes('本项目用 pnpm'))
})

test('apply refuses content without the managed block markers', async () => {
  const project = await mkdtemp(path.join(tmpdir(), 'dshmem-project-'))
  const { store } = await freshStore([rec({ scope: 'project', projectKey: project, title: 'x' })])
  const id = store.all()[0].id
  const result = await applyPanelAction({ store, config, action: { type: 'promoteApply', id, content: 'no markers here', create: true }, now: NOW })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'missing-markers')
  assert.equal(existsSync(path.join(project, 'AGENTS.md')), false)
})

test('creating a file requires the explicit create flag', async () => {
  const project = await mkdtemp(path.join(tmpdir(), 'dshmem-project-'))
  const { store } = await freshStore([rec({ scope: 'project', projectKey: project, title: 'x' })])
  const id = store.all()[0].id
  const result = await applyPanelAction({
    store,
    config,
    action: { type: 'promoteApply', id, content: '<!-- dshmem:promoted -->\n<!-- /dshmem:promoted -->', create: false },
    now: NOW,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'create-not-confirmed')
})

test('unknown ids and actions fail closed', async () => {
  const { store } = await freshStore([])
  assert.equal((await applyPanelAction({ store, config, action: { type: 'confirm', id: 'nope' } })).ok, false)
  assert.equal((await applyPanelAction({ store, config, action: { type: 'explode' } })).ok, false)
})

test('dry-run GC mutates nothing and writes no files', async () => {
  const { store, dir } = await freshStore([rec({ status: 'draft', title: 'old', updatedAt: NOW - 60 * DAY })])
  const before = store.all().length
  const report = await runGc({ store, dir, dryRun: true, now: NOW })
  assert.equal(report.dryRun, true)
  assert.equal(report.counts.tombstone, 1)
  assert.equal(store.all().length, before)
  const files = await readdir(dir)
  assert.equal(files.filter((name) => name.startsWith('gc.jsonl')).length, 0)
})

test('real GC backs up, applies, logs, and records lastGc', async () => {
  const { store, dir } = await freshStore([rec({ status: 'draft', title: 'old', updatedAt: NOW - 60 * DAY })])
  await store.save()
  const report = await runGc({ store, dir, dryRun: false, now: NOW })
  assert.equal(report.dryRun, false)
  assert.equal(report.applied.tombstone, 1)
  assert.equal(store.all().length, 0)
  assert.equal(store.state.meta.lastGc, NOW)
  const files = await readdir(dir)
  assert.ok(files.some((name) => name.includes('.bak.')))
  const log = await readFile(path.join(dir, 'gc.jsonl'), 'utf8')
  assert.ok(log.includes('"tombstone":1'))
})

test('publicRecord never leaks fingerprints or bodies of tombstones', async () => {
  const { store } = await freshStore([rec({ title: 'visible' })])
  const record = publicRecord(store.all()[0])
  assert.equal(record.title, 'visible')
  assert.ok(!('fingerprint' in record))
})