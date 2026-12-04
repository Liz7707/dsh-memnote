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

/**
 * Compute the dashboard numbers.
 * @param {object} input - inputs.
 * @param {object[]} input.records - store records.
 * @param {object[]} input.events - parsed audit events.
 * @param {number} [input.days] - timeline window.
 * @param {number} [input.now] - clock override.
 * @param {number} [input.budgetChars] - index budget for pressure ratio.
 * @returns {object} metrics.
 */
export function computeMetrics({ records, events, days = 14, now = Date.now(), budgetChars = 1800 }) {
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
      duplicateRemembers: duplicates.length,
      duplicates,
    },
    timeline,
  }
}