/**
 * Metrics derived from the audit log and the record store.
 *
 * Everything here is deterministic: no model calls, no human counting. The
 * point is that "did this help" is answered by countable events, not by a
 * person re-reading sessions.
 *
 * @module dsh-memnote/metrics
 */

import { readFile } from 'node:fs/promises'
import { aggregateLlm, DEFAULT_PRICE, estimateCost } from './cost.js'

const DAY = 86_400_000

/** Parse audit.jsonl, tolerating truncated lines and missing files. */
export async function readAudit(file) {
  let raw = ''
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const events = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.event === 'string') events.push(parsed)
    } catch {
      // A partially written last line is expected; skip it.
    }
  }
  return events
}

/** Normalize a title for duplicate detection. */
export function titleKey(title) {
  return String(title ?? '').toLowerCase().replace(/[\s\p{P}]+/gu, '')
}

/** Bigram Jaccard similarity, 0..1. Works for Chinese without tokenization. */
export function similarity(left, right) {
  const a = String(left ?? '')
  const b = String(right ?? '')
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const grams = (value) => {
    const set = new Set()
    for (let index = 0; index + 1 < value.length; index += 1) set.add(value.slice(index, index + 2))
    return set
  }
  const setA = grams(a)
  const setB = grams(b)
  let intersection = 0
  for (const gram of setA) if (setB.has(gram)) intersection += 1
  return intersection / (setA.size + setB.size - intersection)
}

/** Count pairs of records whose titles are near-duplicates (repeated instruction). */
export function duplicatePairs(records, threshold = 0.8) {
  const pairs = []
  for (let index = 0; index < records.length; index += 1) {
    for (let other = index + 1; other < records.length; other += 1) {
      const score = similarity(titleKey(records[index].title), titleKey(records[other].title))
      if (score >= threshold) pairs.push({ left: records[index].id, right: records[other].id, score })
    }
  }
  return pairs
}

function dayKey(at) {
  return new Date(at).toISOString().slice(0, 10)
}

/** Local calendar day, matching how the panel labels "today". */
function localDay(at) {
  return new Date(at).toLocaleDateString('en-CA')
}

function deltaPct(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null
  if (previous === 0) return current === 0 ? 0 : null
  return (current - previous) / previous
}

/**
 * Compute the dashboard numbers.
 * @param {object} input - inputs.
 * @param {object[]} input.records - store records.
 * @param {object[]} input.events - parsed audit events.
 * @param {number} [input.days] - timeline window.
 * @param {number} [input.now] - clock override.
 * @param {number} [input.budgetChars] - index budget for pressure ratio.
 * @param {object[]} [input.llmEvents] - parsed llm.jsonl entries.
 * @param {object} [input.price] - per-million USD rates for cost estimates.
 * @returns {object} metrics.
 */
export function computeMetrics({ records, events, days = 14, now = Date.now(), budgetChars = 1800, llmEvents = [], price = DEFAULT_PRICE }) {
  const injects = events.filter((event) => event.event === 'inject')
  const captures = events.filter((event) => event.event === 'capture-failure')
  const successes = events.filter((event) => event.event === 'capture-success')
  // Pushes are history: a record deleted afterwards still counts. Filtering by
  // live records made efficacy reset to zero after every cleanup.
  const pushes = events.filter((event) => event.event === 'push')

  const injectedIds = new Set()
  let injectChars = 0
  for (const event of injects) {
    if (Array.isArray(event.ids)) for (const id of event.ids) injectedIds.add(id)
    if (Number.isFinite(event.chars)) injectChars += event.chars
  }

  // Per-fingerprint history: first push, and failures after that push.
  const firstPush = new Map()
  for (const event of pushes) {
    if (typeof event.id !== 'string') continue
    const at = Number(event.at) || 0
    const known = firstPush.get(event.id)
    if (known === undefined || at < known) firstPush.set(event.id, at)
  }
  const idByFingerprint = new Map()
  for (const event of captures) {
    if (typeof event.fingerprint === 'string' && typeof event.id === 'string') idByFingerprint.set(event.fingerprint, event.id)
  }
  const recurrence = new Map()
  for (const event of captures) {
    const id = idByFingerprint.get(event.fingerprint)
    if (id === undefined) continue
    const pushedAt = firstPush.get(id)
    if (pushedAt === undefined) continue
    if ((Number(event.at) || 0) > pushedAt) recurrence.set(id, (recurrence.get(id) ?? 0) + 1)
  }

  // Push efficacy: a push counts as effective when the same fingerprint does not
  // fail again within 30 minutes.
  const helps = []
  for (const event of pushes) {
    const at = Number(event.at) || 0
    const id = event.id
    const later = captures.filter((capture) => {
      const captureId = idByFingerprint.get(capture.fingerprint)
      const captureAt = Number(capture.at) || 0
      return captureId === id && captureAt > at && captureAt - at <= 30 * 60_000
    })
    helps.push({ at, id, effective: later.length === 0 })
  }
  const effectivePushes = helps.filter((item) => item.effective).length

  const sessions = new Set(injects.map((event) => event.sessionId).filter((value) => typeof value === 'string'))
  const latestInjection = injects.reduce((latest, event) => {
    const at = Number(event.at) || 0
    return at > latest.at ? { at, chars: Number(event.chars) || 0 } : latest
  }, { at: 0, chars: 0 })

  const confirmed = records.filter((record) => record.status === 'confirmed')
  const duplicates = duplicatePairs(confirmed)
  // Separate hand-written repetition from the auto-capture's structural
  // duplicates (the same stderr twice), so "duplicate instructions" keeps its
  // original meaning instead of being inflated by captured noise.
  const autoIds = new Set(confirmed.filter((record) => typeof record.fingerprint === 'string' && record.fingerprint.length > 0).map((record) => record.id))
  const manualDuplicates = duplicates.filter((pair) => !autoIds.has(pair.left) && !autoIds.has(pair.right))
  const autoDuplicates = duplicates.length - manualDuplicates.length

  const since = now - days * DAY
  const buckets = new Map()
  const bump = (at, key) => {
    if (!Number.isFinite(at) || at < since) return
    const day = dayKey(at)
    const bucket = buckets.get(day) ?? { day, captures: 0, pushes: 0, injects: 0 }
    bucket[key] += 1
    buckets.set(day, bucket)
  }
  for (const event of captures) bump(Number(event.at), 'captures')
  for (const event of pushes) bump(Number(event.at), 'pushes')
  for (const event of injects) bump(Number(event.at), 'injects')
  const timeline = [...buckets.values()].sort((left, right) => left.day.localeCompare(right.day))

  // Last 14 local days, merged from the audit log and the AI ledger. The panel
  // charts and the "today vs yesterday" badges both read this one array.
  const DAY_MS = 86_400_000
  const activityDays = new Map()
  const llmDays = new Map()
  const bucketOfDay = (map, day, create) => {
    const known = map.get(day)
    if (known !== undefined) return known
    const created = create()
    map.set(day, created)
    return created
  }
  for (const event of events) {
    const at = Number(event.at) || 0
    if (!Number.isFinite(at) || at < now - 13 * DAY_MS) continue
    const row = bucketOfDay(activityDays, localDay(at), () => ({ injects: 0, captures: 0, pushes: 0 }))
    if (event.event === 'inject') row.injects += 1
    else if (event.event === 'capture-failure') row.captures += 1
    else if (event.event === 'push') row.pushes += 1
  }
  for (const entry of llmEvents) {
    const at = Number(entry.at) || 0
    if (!Number.isFinite(at) || at < now - 13 * DAY_MS) continue
    const usage = entry?.usage !== null && typeof entry?.usage === 'object' ? entry.usage : {}
    const cost = estimateCost(usage, price)
    const row = bucketOfDay(llmDays, localDay(at), () => ({ calls: 0, tokens: 0, costUsd: 0 }))
    row.calls += 1
    row.tokens += cost.totalTokens
    row.costUsd += Number.isFinite(entry?.costUsd) ? entry.costUsd : cost.totalUsd
  }
  const daily = []
  for (let index = 13; index >= 0; index -= 1) {
    const day = localDay(now - index * DAY_MS)
    const activityRow = activityDays.get(day) ?? { injects: 0, captures: 0, pushes: 0 }
    const llmRow = llmDays.get(day) ?? { calls: 0, tokens: 0, costUsd: 0 }
    daily.push({
      day,
      injects: activityRow.injects,
      captures: activityRow.captures,
      pushes: activityRow.pushes,
      aiCalls: llmRow.calls,
      aiTokens: llmRow.tokens,
      aiCostUsd: Number(llmRow.costUsd.toFixed(6)),
    })
  }
  const todayRow = daily[daily.length - 1]
  const yesterdayRow = daily[daily.length - 2] ?? { injects: 0, captures: 0, pushes: 0, aiCalls: 0, aiTokens: 0, aiCostUsd: 0 }
  const llm = aggregateLlm(llmEvents, { price, now })
  llm.daily = daily.map((row) => ({ day: row.day, calls: row.aiCalls, tokens: row.aiTokens, costUsd: row.aiCostUsd }))
  llm.yesterday = { calls: yesterdayRow.aiCalls, tokens: yesterdayRow.aiTokens, costUsd: yesterdayRow.aiCostUsd }
  llm.delta = {
    callsPct: deltaPct(todayRow.aiCalls, yesterdayRow.aiCalls),
    tokensPct: deltaPct(todayRow.aiTokens, yesterdayRow.aiTokens),
    costPct: deltaPct(todayRow.aiCostUsd, yesterdayRow.aiCostUsd),
  }
  const added7d = records.filter((record) => (record.createdAt ?? 0) > now - 7 * DAY_MS).length
  const addedPrev7d = records.filter((record) => {
    const createdAt = record.createdAt ?? 0
    return createdAt > now - 14 * DAY_MS && createdAt <= now - 7 * DAY_MS
  }).length
  const recentCalls = [...llmEvents]
    .sort((left, right) => (Number(right.at) || 0) - (Number(left.at) || 0))
    .slice(0, 12)
  llm.recent = recentCalls

  return {
    generatedAt: now,
    totals: {
      records: records.length,
      confirmed: confirmed.length,
      draft: records.filter((record) => record.status === 'draft').length,
      archived: records.filter((record) => record.status === 'archived').length,
      lessons: records.filter((record) => record.kind === 'lesson').length,
    },
    cost: {
      injections: injects.length,
      sessions: sessions.size,
      totalChars: injectChars,
      avgChars: injects.length === 0 ? 0 : Math.round(injectChars / injects.length),
      latestChars: latestInjection.chars,
      budget: budgetChars,
      pressure: budgetChars === 0 ? 0 : Math.min(1, latestInjection.chars / budgetChars),
    },
    capture: {
      failures: captures.length,
      uniqueFailures: new Set(captures.map((event) => event.fingerprint)).size,
      successes: successes.length,
      confirmedLessons: records.filter((record) => record.kind === 'lesson' && record.status === 'confirmed').length,
    },
    push: {
      count: pushes.length,
      effective: effectivePushes,
      efficacy: pushes.length === 0 ? null : effectivePushes / pushes.length,
      recurrence: [...recurrence.entries()].map(([id, count]) => ({ id, count })),
    },
    quality: {
      injectedRecords: injectedIds.size,
      duplicateRemembers: manualDuplicates.length,
      duplicateAuto: autoDuplicates,
      duplicates,
    },
    activity: {
      daily,
      today: todayRow,
      yesterday: yesterdayRow,
    },
    growth: { added7d, addedPrev7d },
    llm,
    timeline,
  }
}