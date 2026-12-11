/**
 * Garbage collection for the memory store, following
 * `reports/2026-12-04-DSH记忆系统-自研可行性与设计.md` §3.6 / §3.6.1.
 *
 * Invariants:
 *  - `confirmed` records are never deleted: only archived, or sealed to a
 *    yearly markdown file and replaced by one pointer row per year;
 *  - each run mutates at most 15% of the store;
 *  - every run backs up first and appends to `gc.jsonl`;
 *  - a merge keeps the record with more evidence and deprecates the other.
 *
 * @module dsh-memnote/gc
 */

import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises'
import path from 'node:path'
import { hashOf, scoreOf } from './store.js'

const DAY = 86_400_000
const MAX_CHANGE_RATIO = 0.15

/** Per-policy thresholds, mirroring the design's three tiers. */
export const POLICIES = {
  conservative: { staleDays: 180, draftDays: 60, deprecatedDays: 60, sealDays: Infinity },
  standard: { staleDays: 90, draftDays: 30, deprecatedDays: 30, sealDays: 365 },
  aggressive: { staleDays: 30, draftDays: 14, deprecatedDays: 14, sealDays: 180 },
}

/** Resolve a policy name (or a partial override) to thresholds. */
export function resolvePolicy(value) {
  const base = POLICIES.standard
  const named = typeof value === 'string' ? POLICIES[value] : undefined
  if (named !== undefined) return { ...named }
  if (value !== null && typeof value === 'object') {
    return {
      staleDays: Number.isFinite(value.staleDays) ? value.staleDays : base.staleDays,
      draftDays: Number.isFinite(value.draftDays) ? value.draftDays : base.draftDays,
      deprecatedDays: Number.isFinite(value.deprecatedDays) ? value.deprecatedDays : base.deprecatedDays,
      sealDays: Number.isFinite(value.sealDays) ? value.sealDays : base.sealDays,
    }
  }
  return { ...base }
}

function ageDays(at, now) {
  return Math.max(0, (now - at) / DAY)
}

function titleKey(title) {
  return String(title ?? '').toLowerCase().replace(/[\s\p{P}]+/gu, '')
}

function bigrams(value) {
  const text = String(value ?? '')
  const set = new Set()
  for (let index = 0; index + 1 < text.length; index += 1) set.add(text.slice(index, index + 2))
  return set
}

/** Bigram Jaccard similarity, 0..1. */
export function similarity(left, right) {
  const aText = String(left ?? '')
  const bText = String(right ?? '')
  if (aText === bText) return aText.length === 0 ? 0 : 1
  const a = bigrams(aText)
  const b = bigrams(bText)
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * Evidence weight used to pick the survivor of a merge: a longer quote carries
 * more context and recurrence proves the pitfall is real. Injection counts are
 * deliberately absent: being shown is not evidence of being useful.
 */
export function evidenceScore(record) {
  const quote = String(record.evidence?.quote ?? '').length
  return quote + (record.recurrence ?? 1) * 10
}

/** Replace relative dates with absolute ones, anchored on the record's update time. */
export function normalizeDates(text, at) {
  const day = new Date(at)
  const iso = (offset) => {
    const date = new Date(day.getTime() - offset * DAY)
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }
  const map = [
    [/(今[天日])/g, iso(0)],
    [/(昨[天日])/g, iso(1)],
    [/(前[天日])/g, iso(2)],
    [/(上[周週])/g, iso(7)],
    [/(上[个個]月)/g, iso(30)],
    [/(去[年n])/g, iso(365)],
  ]
  let out = String(text ?? '')
  for (const [pattern, value] of map) out = out.replace(pattern, value)
  return out
}

/**
 * Near-duplicate clusters within one scope. Design requires both a similar
 * title (`>0.85`) and substantially overlapping body (`>=0.5`); the body check
 * is what stops "改完重启" and "改完要重启" from merging two different rules.
 */
export function clustersOf(records, { titleThreshold = 0.85, bodyThreshold = 0.5 } = {}) {
  const groups = new Map()
  for (const record of records) {
    if (record.status === 'archived') continue
    const key = `${record.scope}:${record.projectKey ?? ''}`
    const bucket = groups.get(key) ?? []
    bucket.push(record)
    groups.set(key, bucket)
  }
  const clusters = []
  for (const bucket of groups.values()) {
    const used = new Set()
    for (let index = 0; index < bucket.length; index += 1) {
      if (used.has(bucket[index].id)) continue
      const cluster = [bucket[index]]
      used.add(bucket[index].id)
      for (let other = index + 1; other < bucket.length; other += 1) {
        if (used.has(bucket[other].id)) continue
        const titleScore = similarity(titleKey(bucket[index].title), titleKey(bucket[other].title))
        const bodyScore = similarity(bucket[index].body, bucket[other].body)
        if (titleScore > titleThreshold && bodyScore >= bodyThreshold) {
          cluster.push(bucket[other])
          used.add(bucket[other].id)
        }
      }
      if (cluster.length > 1) clusters.push(cluster)
    }
  }
  return clusters
}

/**
 * Whether an automatic run should fire. The weekly cadence is the floor, not
 * the only trigger: a burst that adds many records in one day (the observed
 * failure mode) schedules GC as soon as the volume threshold is crossed.
 * @param {object} input - trigger inputs.
 * @param {object[]} input.records - live records.
 * @param {object[]} input.events - audit events.
 * @param {number} [input.lastGc] - last run timestamp.
 * @param {number} [input.now] - clock override.
 * @param {number} [input.budgetChars] - index budget.
 * @param {number} [input.latestChars] - latest injected characters.
 * @param {number} [input.recordsSinceGc] - records updated since the last run.
 * @param {number} [input.volumeThreshold] - added-record count that forces a run.
 * @returns {{due: boolean, reason: string, sessions: number}} decision.
 */
export function shouldAutoRun({ records, events, lastGc = 0, now = Date.now(), budgetChars = 1800, latestChars = 0, recordsSinceGc = 0, volumeThreshold = 40 }) {
  const sessions = new Set()
  let latest = latestChars
  for (const event of events) {
    if (event?.event !== 'inject') continue
    if ((Number(event.at) || 0) <= lastGc) continue
    if (typeof event.sessionId === 'string') sessions.add(event.sessionId)
  }
  if (recordsSinceGc >= volumeThreshold) return { due: true, reason: 'volume', sessions: sessions.size }
  if (now - lastGc < 7 * DAY) return { due: false, reason: 'too-soon', sessions: sessions.size }
  const confirmed = records.filter((record) => record.status === 'confirmed').length
  if (sessions.size < 5) return { due: false, reason: 'too-few-sessions', sessions: sessions.size }
  if (latest > 0 && latest / budgetChars < 0.8 && confirmed <= 200) {
    return { due: false, reason: 'low-pressure', sessions: sessions.size }
  }
  return { due: true, reason: 'due', sessions: sessions.size }
}

/**
 * Compute a GC plan without touching the store.
 * @param {object} input - plan input.
 * @param {object[]} input.records - live records.
 * @param {number} [input.now] - clock override.
 * @param {number} [input.capRatio] - max share of records touched.
 * @param {string|object} [input.policy] - tier name or thresholds.
 * @param {{projectCap:number, userCap:number}} [input.caps] - candidate pool caps.
 * @returns {object} plan with actions and counters.
 */
export function planGc({ records, now = Date.now(), capRatio = MAX_CHANGE_RATIO, policy = 'standard', caps = { projectCap: 300, userCap: 100 } }) {
  const limits = resolvePolicy(policy)
  const actions = []
  const clusters = clustersOf(records)
  for (const cluster of clusters) {
    const ranked = cluster.slice().sort((left, right) => {
      const diff = evidenceScore(right) - evidenceScore(left)
      return diff !== 0 ? diff : scoreOf(right) - scoreOf(left)
    })
    const keep = ranked[0]
    for (const drop of ranked.slice(1)) {
      actions.push({ type: 'merge', keep: keep.id, drop: drop.id, reason: 'near-duplicate title and body' })
    }
  }

  for (const record of records) {
    if (record.status === 'draft' || record.status === 'archived') continue
    const at = normalizeDates(record.title, record.updatedAt ?? record.createdAt ?? now)
    const bodyAt = normalizeDates(record.body, record.updatedAt ?? record.createdAt ?? now)
    if (at !== record.title || bodyAt !== record.body) {
      actions.push({ type: 'normalize', id: record.id, title: at, body: bodyAt })
    }
  }

  for (const record of records) {
    if (record.status !== 'confirmed') continue
    const last = record.updatedAt ?? record.createdAt ?? now
    if (ageDays(last, now) > limits.staleDays && (record.confidence ?? 0) < 0.4) {
      actions.push({ type: 'archive', id: record.id, reason: `unused ${limits.staleDays}d and low confidence` })
    }
  }

  // Candidate-pool caps are part of the lifecycle, not just of write time.
  const confirmed = records.filter((record) => record.status === 'confirmed')
  const groups = new Map()
  for (const record of confirmed) {
    const key = record.scope === 'user' ? 'user' : `project:${record.projectKey ?? 'unknown'}`
    const bucket = groups.get(key) ?? []
    bucket.push(record)
    groups.set(key, bucket)
  }
  for (const [key, bucket] of groups) {
    const cap = key === 'user' ? caps.userCap : caps.projectCap
    if (bucket.length <= cap) continue
    const ranked = bucket.slice().sort((left, right) => scoreOf(left) - scoreOf(right))
    for (const record of ranked.slice(0, bucket.length - cap)) {
      actions.push({ type: 'archive', id: record.id, reason: 'candidate-pool cap' })
    }
  }

  for (const record of records) {
    if (record.status !== 'deprecated') continue
    // Only merged duplicates become tombstones; a record a person rejected stays
    // visible as `deprecated` (deleting it is their call, via the panel).
    if (typeof record.supersedes !== 'string') continue
    const at = record.updatedAt ?? record.createdAt ?? now
    if (ageDays(at, now) > limits.deprecatedDays) {
      actions.push({ type: 'tombstone', id: record.id, reason: 'duplicate' })
    }
  }

  for (const record of records) {
    if (record.status !== 'draft') continue
    const at = record.updatedAt ?? record.createdAt ?? now
    if (ageDays(at, now) > limits.draftDays && (record.recurrence ?? 1) < 2) {
      actions.push({ type: 'tombstone', id: record.id, reason: 'draft-expired' })
    }
  }

  for (const record of records) {
    if (record.status !== 'archived') continue
    if (!Number.isFinite(limits.sealDays)) continue
    const at = record.updatedAt ?? record.createdAt ?? now
    if (ageDays(at, now) > limits.sealDays) actions.push({ type: 'seal', id: record.id })
  }

  const cap = Math.max(1, Math.floor(records.length * capRatio))
  const limited = actions.slice(0, cap)
  return {
    now,
    policy: typeof policy === 'string' ? policy : 'custom',
    scanned: records.length,
    cap,
    truncated: actions.length > limited.length,
    planned: actions.length,
    actions: limited,
    counts: countActions(limited),
  }
}

function countActions(actions) {
  const counts = { merge: 0, normalize: 0, archive: 0, tombstone: 0, seal: 0 }
  for (const action of actions) counts[action.type] = (counts[action.type] ?? 0) + 1
  return counts
}

/**
 * Apply a plan to the store (sealing is handled by {@link sealToFile}).
 * @param {object} store - Store instance.
 * @param {object} plan - output of {@link planGc}.
 * @param {number} [now] - clock override.
 * @returns {object} applied counts.
 */
export function applyPlan(store, plan, now = plan.now ?? Date.now()) {
  const applied = { merge: 0, normalize: 0, archive: 0, tombstone: 0, seal: 0 }
  const byId = new Map(store.all().map((record) => [record.id, record]))
  for (const action of plan.actions) {
    if (action.type === 'merge') {
      const keep = byId.get(action.keep)
      const drop = byId.get(action.drop)
      if (keep === undefined || drop === undefined) continue
      const signals = new Set([...(keep.signals ?? []), ...(drop.signals ?? [])])
      keep.signals = [...signals].slice(0, 8)
      keep.recurrence = (keep.recurrence ?? 1) + (drop.recurrence ?? 1)
      if ((drop.evidence?.quote?.length ?? 0) > (keep.evidence?.quote?.length ?? 0)) keep.evidence = drop.evidence
      drop.status = 'deprecated'
      drop.supersedes = keep.id
      drop.updatedAt = now
      applied.merge += 1
      continue
    }
    if (action.type === 'tombstone') {
      if (store.tombstone(action.id, action.reason ?? 'gc')) applied.tombstone += 1
      continue
    }
    const record = byId.get(action.id)
    if (record === undefined) continue
    if (action.type === 'normalize') {
      record.title = action.title
      record.body = action.body
      record.updatedAt = now
      applied.normalize += 1
      continue
    }
    if (action.type === 'archive') {
      record.status = 'archived'
      record.updatedAt = now
      applied.archive += 1
    }
  }
  return applied
}

/**
 * Write sealed records into `archive-YYYY.md` (grouped by kind, with evidence
 * ids) and replace them in the store with one pointer row per year.
 * @param {object} input - inputs.
 * @param {object} input.store - Store instance.
 * @param {string} input.dir - data directory.
 * @param {object} input.plan - GC plan.
 * @param {number} [input.now] - clock override.
 * @returns {Promise<object[]>} written files.
 */
export async function sealToFile({ store, dir, plan, now = Date.now() }) {
  const sealed = []
  const byYear = new Map()
  for (const action of plan.actions) {
    if (action.type !== 'seal') continue
    const record = store.byId(action.id)
    if (record === undefined) continue
    sealed.push(record)
    const year = new Date(record.updatedAt ?? now).getFullYear()
    const list = byYear.get(year) ?? []
    list.push(record)
    byYear.set(year, list)
  }
  if (sealed.length === 0) return []

  await mkdir(dir, { recursive: true })
  const written = []
  for (const [year, records] of byYear) {
    const file = path.join(dir, `archive-${year}.md`)
    const byKind = new Map()
    for (const record of records) {
      const list = byKind.get(record.kind) ?? []
      list.push(record)
      byKind.set(record.kind, list)
    }
    const lines = [
      `# 归档记忆 ${year}`,
      '',
      `> 由 dsh-memnote GC 于 ${new Date(now).toISOString()} 封存；正文保留，库里只留一行指针。`,
      '',
    ]
    for (const [kind, list] of byKind) {
      lines.push(`## ${kind}`, '')
      for (const record of list) {
        lines.push(`### ${record.title}`, '', `- id: \`${record.id}\` · scope: ${record.scope} · 证据会话: ${record.evidence?.sessionId ?? '—'}`, '', record.body, '')
      }
    }
    await appendFile(file, `${lines.join('\n')}\n`, 'utf8')
    written.push({ file, count: records.length, year })
  }

  // Replace the sealed rows with one pointer per year (design §3.6.1).
  for (const entry of written) {
    store.add({
      kind: 'reference',
      scope: 'user',
      title: `归档 ${entry.year} 年记忆（${entry.count} 条）`,
      oneLiner: path.basename(entry.file),
      body: `已封存至 ${entry.file}；需要时用文件检索。`,
      status: 'confirmed',
      confidence: 0.3,
    })
  }
  store.dropMany(sealed.map((record) => record.id))
  return written
}

/** Copy the store file before a GC run. */
export async function backupStore(file, now = Date.now()) {
  try {
    const raw = await readFile(file, 'utf8')
    const target = `${file}.bak.${now}`
    await writeFile(target, raw, 'utf8')
    return target
  } catch {
    return undefined
  }
}

/** Append one GC report line. */
export async function logGc(dir, report) {
  await mkdir(dir, { recursive: true })
  await appendFile(path.join(dir, 'gc.jsonl'), `${JSON.stringify(report)}\n`, 'utf8')
}