/**
 * Host-side control surface for the settings panel.
 *
 * The panel never touches files: it calls these functions through the plugin's
 * transport, and every mutation goes through the same invariants as the agent
 * tools (tombstone, caps, audit).
 *
 * @module dsh-memnote/control
 */

import { existsSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { looksSecret } from './extract.js'
import { applyPlan, backupStore, logGc, planGc, sealToFile } from './gc.js'
import { dshHome } from './store.js'

const EDITABLE = new Set(['title', 'oneLiner', 'body', 'kind', 'scope', 'pinned'])
const KINDS = new Set(['fact', 'decision', 'lesson', 'preference', 'reference'])
const CONFIG_LIMITS = {
  maxIndexChars: [200, 4000],
  maxUserChars: [0, 2000],
  projectCap: [10, 2000],
  userCap: [10, 500],
}

/** Public shape of one record (no internals such as fingerprint). */
export function publicRecord(record) {
  return {
    id: record.id,
    kind: record.kind,
    scope: record.scope,
    status: record.status,
    title: record.title,
    oneLiner: record.oneLiner ?? '',
    body: record.body,
    recurrence: record.recurrence ?? 1,
    confidence: record.confidence ?? 0,
    pinned: record.pinned === true,
    updatedAt: record.updatedAt ?? record.createdAt ?? 0,
    createdAt: record.createdAt ?? 0,
    projectKey: record.projectKey ?? '',
    evidence: record.evidence ?? {},
    resolution: record.resolution,
    resolutionSource: record.resolutionSource ?? '',
    promotedTo: record.promotedTo ?? '',
    ai: record.ai ?? null,
  }
}

/** Public shape of the runtime config (no file paths beyond the store). */
export function publicConfig(config) {
  return {
    maxIndexChars: config.maxIndexChars,
    maxUserChars: config.maxUserChars,
    maxBodyChars: config.maxBodyChars,
    autoCapture: config.autoCapture,
    pushOnFailure: config.pushOnFailure,
    promptHint: config.promptHint,
    projectCap: config.projectCap,
    userCap: config.userCap,
    gcPolicy: config.gcPolicy,
    gcAuto: config.gcAuto,
    aiEnabled: config.ai?.enabled === true,
    aiAuto: config.ai?.auto === true,
    aiProvider: config.ai?.provider ?? '',
    aiModel: config.ai?.model ?? '',
    aiMinRecurrence: config.ai?.minRecurrence ?? 2,
    aiMaxCallsPerDay: config.ai?.maxCallsPerDay ?? 0,
    aiMaxTokensPerDay: config.ai?.maxTokensPerDay ?? 0,
    aiPriceInputPerM: config.ai?.price?.inputPerM ?? 0,
    aiPriceOutputPerM: config.ai?.price?.outputPerM ?? 0,
    aiPriceCacheReadPerM: config.ai?.price?.cacheReadPerM ?? 0,
    storeDir: config.storeDir,
  }
}

/**
 * Snapshot for the panel.
 * @param {object} input - inputs.
 * @param {object} input.store - loaded Store.
 * @param {object} input.config - normalized config.
 * @param {object} input.index - `{ text, ids }` rendered index.
 * @param {object} [input.metrics] - metrics from computeMetrics.
 * @param {number} [input.now] - clock override.
 * @returns {object} panel state.
 */
export function panelState({ store, config, index, metrics, now = Date.now(), query = {} }) {
  const all = store.all()
    .slice()
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  const keyword = String(query.q ?? '').trim().toLowerCase()
  const status = typeof query.status === 'string' ? query.status : 'all'
  const filtered = all.filter((record) => {
    if (status === 'draft' && record.status !== 'draft') return false
    if (status === 'confirmed' && record.status !== 'confirmed') return false
    if (status === 'archived' && record.status !== 'archived' && record.status !== 'deprecated') return false
    if (keyword.length === 0) return true
    return `${record.title} ${record.body} ${record.oneLiner ?? ''}`.toLowerCase().includes(keyword)
  })
  const offset = Math.max(0, Math.trunc(Number(query.offset) || 0))
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(query.limit) || 100)))
  const kindCounts = {}
  for (const record of all) kindCounts[record.kind] = (kindCounts[record.kind] ?? 0) + 1
  const llmRecent = (metrics?.llm?.recent ?? []).map((entry) => ({
    ...entry,
    title: store.byId(entry.recordId)?.title ?? '',
  }))
  return {
    at: now,
    config: publicConfig(config),
    stats: store.stats(),
    kindCounts,
    index: {
      text: index.text,
      chars: index.text.length,
      budget: config.maxIndexChars + config.maxUserChars,
      ids: index.ids,
    },
    metrics: metrics ?? null,
    llmRecent,
    records: filtered.slice(offset, offset + limit).map(publicRecord),
    page: { total: filtered.length, offset, limit, status },
    gc: {
      last: store.state.meta?.lastGc ?? 0,
    },
  }
}

function lookup(store, id) {
  if (typeof id !== 'string' || id.length < 4) return { error: 'not-found' }
  const exact = store.byId(id)
  if (exact !== undefined) return { record: exact }
  const matches = store.all().filter((record) => record.id.startsWith(id))
  if (matches.length === 1) return { record: matches[0] }
  return { error: matches.length === 0 ? 'not-found' : 'ambiguous' }
}

const PROMOTE_START = '<!-- dshmem:promoted -->'
const PROMOTE_END = '<!-- /dshmem:promoted -->'
const MAX_AGENTS_BYTES = 64 * 1024

const PROMOTE_SKELETON = [
  '# AGENTS.md',
  '',
  '> 本项目级规则文件。下面是 dsh-memnote 生成的初稿，你可以任意修改；',
  '> 文件由你掌控，插件只在托管块里追加内容。',
  '',
].join('\n')

/** Where a promotion would land: global file for user scope, project file otherwise. */
export function promotionTarget(record) {
  if (record?.scope === 'user') return { file: path.join(dshHome(), 'AGENTS.md'), scope: 'user' }
  if (typeof record?.projectKey !== 'string' || !path.isAbsolute(record.projectKey)) return { reason: 'no-project' }
  return { file: path.join(record.projectKey, 'AGENTS.md'), scope: 'project' }
}

function promotionLine(record, now) {
  const oneLiner = record.oneLiner ? ` —— ${record.oneLiner}` : ''
  return `- ${record.title}${oneLiner}（${new Date(now).toISOString().slice(0, 7)}）`
}

/** Insert one line into the managed block, or append a block when absent. */
export function insertPromotedLine(raw, line) {
  const text = String(raw ?? '')
  const start = text.indexOf(PROMOTE_START)
  const end = text.indexOf(PROMOTE_END)
  if (start >= 0 && end > start) {
    return `${text.slice(0, end).replace(/\s*$/, '')}\n${line}\n${text.slice(end)}`
  }
  return `${text.replace(/\s*$/, '')}\n\n${PROMOTE_START}\n${line}\n${PROMOTE_END}\n`
}

/**
 * Phase 1 of promotion: compute the exact file content a human will review.
 * Nothing is written here.
 * @param {object} input - inputs.
 * @param {object} input.record - record being promoted.
 * @param {number} [input.now] - clock override.
 * @returns {Promise<object>} `{ ok, file, scope, create, content }`.
 */
export async function previewPromotion({ record, now = Date.now() }) {
  if (record === null || typeof record !== 'object') return { ok: false, reason: 'not-found' }
  const target = promotionTarget(record)
  if (target.reason) return { ok: false, reason: target.reason }
  const exists = existsSync(target.file)
  const line = promotionLine(record, now)
  if (!exists) {
    if (!existsSync(path.dirname(target.file))) return { ok: false, reason: 'no-project-dir' }
    return {
      ok: true,
      file: target.file,
      scope: target.scope,
      create: true,
      content: `${PROMOTE_SKELETON}${PROMOTE_START}\n${line}\n${PROMOTE_END}\n`,
    }
  }
  const raw = await readFile(target.file, 'utf8')
  return { ok: true, file: target.file, scope: target.scope, create: false, content: insertPromotedLine(raw, line) }
}

/**
 * Phase 2 of promotion: write exactly the content the human confirmed. The
 * target path is recomputed from the record, never taken from the request.
 * @param {object} input - inputs.
 * @param {object} input.record - record being promoted.
 * @param {string} input.content - reviewed file content.
 * @param {boolean} [input.create] - required when the file does not exist yet.
 * @param {number} [input.now] - clock override.
 * @returns {Promise<object>} `{ ok, file, scope, created }`.
 */
export async function applyPromotion({ record, content, create = false, now = Date.now() }) {
  if (record === null || typeof record !== 'object') return { ok: false, reason: 'not-found' }
  const target = promotionTarget(record)
  if (target.reason) return { ok: false, reason: target.reason }
  const text = String(content ?? '')
  if (!text.includes(PROMOTE_START) || !text.includes(PROMOTE_END)) return { ok: false, reason: 'missing-markers' }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_AGENTS_BYTES) return { ok: false, reason: 'too-large' }

  const exists = existsSync(target.file)
  if (!exists) {
    if (create !== true) return { ok: false, reason: 'create-not-confirmed' }
    if (!existsSync(path.dirname(target.file))) return { ok: false, reason: 'no-project-dir' }
  } else {
    await writeFile(`${target.file}.bak.${now}`, await readFile(target.file, 'utf8'), 'utf8')
  }
  const temp = `${target.file}.${process.pid}.tmp`
  await writeFile(temp, text, 'utf8')
  await rename(temp, target.file)

  record.status = 'archived'
  record.promotedTo = target.file
  record.updatedAt = now
  return { ok: true, file: target.file, scope: target.scope, created: !exists }
}

/**
 * Apply one panel action.
 * @param {object} input - inputs.
 * @param {object} input.store - loaded Store.
 * @param {object} input.config - normalized config.
 * @param {object} input.action - `{ type, ... }`.
 * @param {number} [input.now] - clock override.
 * @returns {Promise<object>} `{ ok, changed, id?, reason? }`.
 */
export async function applyPanelAction({ store, config, action, now = Date.now() }) {
  const type = String(action?.type ?? '')
  const found = lookup(store, action?.id)
  if (found.error !== undefined && type !== 'setConfig' && type !== 'rebuild') {
    return { ok: false, reason: found.error }
  }
  const record = found.record

  if (type === 'confirm' || type === 'restore') {
    if (record.status === 'confirmed' && type === 'confirm') return { ok: true, changed: false, id: record.id }
    record.status = 'confirmed'
    record.confidence = Math.max(record.confidence ?? 0.5, type === 'restore' ? 0.7 : 0.75)
    record.updatedAt = now
    return { ok: true, changed: true, id: record.id }
  }

  if (type === 'reject') {
    record.status = 'deprecated'
    record.updatedAt = now
    return { ok: true, changed: true, id: record.id }
  }

  if (type === 'edit') {
    const patch = action.patch !== null && typeof action.patch === 'object' ? action.patch : {}
    const candidate = [patch.title, patch.oneLiner, patch.body].filter((value) => typeof value === 'string').join('\n')
    if (candidate.length > 0 && looksSecret(candidate)) return { ok: false, reason: 'secret' }
    let changed = false
    for (const key of Object.keys(patch)) {
      if (!EDITABLE.has(key)) continue
      if (key === 'kind' && !KINDS.has(patch[key])) continue
      const value = key === 'pinned' ? patch[key] === true : String(patch[key] ?? '').slice(0, key === 'body' ? config.maxBodyChars : 200)
      if (record[key] !== value) {
        record[key] = value
        changed = true
      }
    }
    if (changed) record.updatedAt = now
    return { ok: true, changed, id: record.id }
  }

  if (type === 'pin') {
    record.pinned = action.pinned !== false
    record.updatedAt = now
    return { ok: true, changed: true, id: record.id }
  }

  if (type === 'remove') {
    const reason = ['wrong', 'obsolete', 'duplicate', 'secret', 'user'].includes(action.reason) ? action.reason : 'user'
    store.tombstone(record.id, reason)
    return { ok: true, changed: true, id: record.id }
  }

  if (type === 'promotePreview') {
    const preview = await previewPromotion({ record, now })
    return preview.ok ? { ok: true, changed: false, id: record.id, ...preview } : preview
  }

  if (type === 'promoteApply') {
    const result = await applyPromotion({ record, content: action.content, create: action.create === true, now })
    return result.ok ? { ok: true, changed: true, id: record.id, ...result } : result
  }

  if (type === 'rebuild') {
    // Snapshots are frozen per agent; this re-renders the current index and
    // records the time, so the panel can show what the next session will get.
    store.state.meta = { ...(store.state.meta ?? {}), indexBuiltAt: now }
    return { ok: true, changed: true }
  }

  if (type === 'setConfig') {
    const patch = action.patch !== null && typeof action.patch === 'object' ? action.patch : {}
    let changed = false
    for (const key of ['autoCapture', 'pushOnFailure', 'promptHint']) {
      if (typeof patch[key] === 'boolean' && config[key] !== patch[key]) {
        config[key] = patch[key]
        changed = true
      }
    }
    if (typeof patch.aiEnabled === 'boolean' && config.ai !== undefined && config.ai.enabled !== patch.aiEnabled) {
      config.ai.enabled = patch.aiEnabled
      changed = true
    }
    if (typeof patch.aiAuto === 'boolean' && config.ai !== undefined && config.ai.auto !== patch.aiAuto) {
      config.ai.auto = patch.aiAuto
      changed = true
    }
    if (Number.isFinite(Number(patch.aiMinRecurrence)) && config.ai !== undefined) {
      const value = Math.min(10, Math.max(1, Math.trunc(Number(patch.aiMinRecurrence))))
      if (config.ai.minRecurrence !== value) {
        config.ai.minRecurrence = value
        changed = true
      }
    }
    for (const [key, [min, max]] of Object.entries(CONFIG_LIMITS)) {
      const value = Math.trunc(Number(patch[key]))
      if (!Number.isFinite(value)) continue
      const clamped = Math.min(max, Math.max(min, value))
      if (config[key] !== clamped) {
        config[key] = clamped
        changed = true
      }
    }
    for (const key of ['gcPolicy']) {
      if (['conservative', 'standard', 'aggressive'].includes(patch[key]) && config[key] !== patch[key]) {
        config[key] = patch[key]
        changed = true
      }
    }
    if (typeof patch.gcAuto === 'boolean' && config.gcAuto !== patch.gcAuto) {
      config.gcAuto = patch.gcAuto
      changed = true
    }
    return { ok: true, changed }
  }

  return { ok: false, reason: 'unknown-action' }
}

/**
 * Run GC: plan, optionally apply with backup and log.
 * @param {object} input - inputs.
 * @param {object} input.store - loaded Store.
 * @param {string} input.dir - data directory.
 * @param {boolean} [input.dryRun] - plan only.
 * @param {number} [input.now] - clock override.
 * @param {string} [input.policy] - lifecycle tier.
 * @param {object} [input.caps] - candidate pool caps.
 * @returns {Promise<object>} report.
 */
export async function runGc({ store, dir, dryRun = true, now = Date.now(), policy = 'standard', caps = { projectCap: 300, userCap: 100 } }) {
  const plan = planGc({ records: store.all(), now, policy, caps })
  if (dryRun) return { dryRun: true, ...plan }
  const backup = await backupStore(store.file, now)
  const applied = applyPlan(store, plan, now)
  const sealed = await sealToFile({ store, dir, plan, now })
  store.state.meta = { ...(store.state.meta ?? {}), lastGc: now }
  await store.save()
  const report = {
    at: now,
    dryRun: false,
    policy: plan.policy,
    backup,
    applied,
    sealed: sealed.map((entry) => ({ file: entry.file, count: entry.count, year: entry.year })),
    counts: plan.counts,
    scanned: plan.scanned,
    truncated: plan.truncated,
  }
  await logGc(dir, report)
  return report
}