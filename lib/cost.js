/**
 * Cost ledger for model-backed memory work.
 *
 * Every auxiliary LLM call appends one line to `llm.jsonl`, whether it
 * succeeded or failed. The ledger is the durable source for "how much did the
 * AI layer cost", so a later run summary never has to guess from context.
 *
 * Prices are configuration, not billing truth: usage tokens come from the
 * provider, the per-million rates come from config, and `totalUsd` is an
 * estimate in USD.
 *
 * @module dsh-memnote/cost
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** Default USD rates per million tokens; override from config. */
export const DEFAULT_PRICE = {
  inputPerM: 0.27,
  outputPerM: 1.1,
  cacheReadPerM: 0.07,
}

/** Clamp one configured rate to a finite non-negative number. */
function rate(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** Normalize a price patch onto {@link DEFAULT_PRICE}. */
export function normalizePrice(price = {}) {
  return {
    inputPerM: rate(price?.inputPerM, DEFAULT_PRICE.inputPerM),
    outputPerM: rate(price?.outputPerM, DEFAULT_PRICE.outputPerM),
    cacheReadPerM: rate(price?.cacheReadPerM, DEFAULT_PRICE.cacheReadPerM),
  }
}

/**
 * Estimate one call's cost from provider usage.
 * Cache-hit input is billed at its own rate; the rest of the input at the
 * cache-miss rate. Missing usage yields zero.
 * @param {object} [usage] - `{ inputTokens, outputTokens, cacheReadTokens }`.
 * @param {object} [price] - per-million rates.
 * @returns {{inputTokens:number,outputTokens:number,cacheReadTokens:number,totalTokens:number,inputUsd:number,outputUsd:number,cacheReadUsd:number,totalUsd:number}} estimate.
 */
export function estimateCost(usage = {}, price = DEFAULT_PRICE) {
  const rates = normalizePrice(price)
  const inputTokens = Math.max(0, Math.trunc(Number(usage?.inputTokens) || 0))
  const outputTokens = Math.max(0, Math.trunc(Number(usage?.outputTokens) || 0))
  const cacheReadTokens = Math.max(0, Math.trunc(Number(usage?.cacheReadTokens) || 0))
  const billableInput = Math.max(0, inputTokens - cacheReadTokens)
  const inputUsd = (billableInput / 1_000_000) * rates.inputPerM
  const outputUsd = (outputTokens / 1_000_000) * rates.outputPerM
  const cacheReadUsd = (cacheReadTokens / 1_000_000) * rates.cacheReadPerM
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens: inputTokens + outputTokens,
    inputUsd,
    outputUsd,
    cacheReadUsd,
    totalUsd: inputUsd + outputUsd + cacheReadUsd,
  }
}

/** Local calendar day (`YYYY-MM-DD`) for caps and the human-facing summary. */
export function dayOf(at) {
  try {
    return new Date(at).toLocaleDateString('en-CA')
  } catch {
    return ''
  }
}

/** Path of the ledger file inside one store directory. */
export function llmFile(dir) {
  return path.join(dir, 'llm.jsonl')
}

/**
 * Append one ledger entry. Best-effort: failure never breaks a capture.
 * @param {string} dir - store directory.
 * @param {object} entry - ledger fields (`ok`, `usage`, `costUsd`, ...).
 * @returns {Promise<void>} after the append attempt.
 */
export async function appendLlmEvent(dir, entry) {
  try {
    await mkdir(dir, { recursive: true })
    const line = JSON.stringify({ at: Date.now(), ...entry })
    await appendFile(llmFile(dir), `${line}\n`, 'utf8')
  } catch {
    // Cost accounting is observability, never a hard dependency.
  }
}

/**
 * Read the ledger, tolerating a missing file and a partially written tail.
 * @param {string} dir - store directory.
 * @returns {Promise<object[]>} parsed entries.
 */
export async function readLlmEvents(dir) {
  let raw = ''
  try {
    raw = await readFile(llmFile(dir), 'utf8')
  } catch {
    return []
  }
  const entries = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') entries.push(parsed)
    } catch {
      // A partially written last line is expected; skip it.
    }
  }
  return entries
}

/**
 * Aggregate the ledger for the report and for daily caps.
 * @param {object[]} entries - ledger entries.
 * @param {object} [options] - aggregation options.
 * @param {object} [options.price] - per-million rates.
 * @param {number} [options.now] - clock override.
 * @returns {object} totals, today's spend, per-model rows, and recent entries.
 */
export function aggregateLlm(entries = [], { price = DEFAULT_PRICE, now = Date.now() } = {}) {
  const rates = normalizePrice(price)
  const totals = {
    calls: 0,
    ok: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    ms: 0,
  }
  const byModel = new Map()
  const today = dayOf(now)
  const todayTotals = { calls: 0, tokens: 0, costUsd: 0 }
  for (const entry of entries) {
    const usage = entry?.usage !== null && typeof entry?.usage === 'object' ? entry.usage : {}
    const cost = estimateCost(usage, rates)
    const ok = entry?.ok === true
    totals.calls += 1
    totals.ok += ok ? 1 : 0
    totals.failed += ok ? 0 : 1
    totals.inputTokens += cost.inputTokens
    totals.outputTokens += cost.outputTokens
    totals.cacheReadTokens += cost.cacheReadTokens
    totals.totalTokens += cost.totalTokens
    totals.costUsd += Number.isFinite(entry?.costUsd) ? entry.costUsd : cost.totalUsd
    totals.ms += Math.max(0, Math.trunc(Number(entry?.ms) || 0))
    if (dayOf(entry?.at) === today) {
      todayTotals.calls += 1
      todayTotals.tokens += cost.totalTokens
      todayTotals.costUsd += Number.isFinite(entry?.costUsd) ? entry.costUsd : cost.totalUsd
    }
    const model = typeof entry?.model === 'string' && entry.model.length > 0 ? entry.model : '(unknown)'
    const row = byModel.get(model) ?? { model, calls: 0, tokens: 0, costUsd: 0 }
    row.calls += 1
    row.tokens += cost.totalTokens
    row.costUsd += Number.isFinite(entry?.costUsd) ? entry.costUsd : cost.totalUsd
    byModel.set(model, row)
  }
  const recent = entries.slice(-10).reverse()
  return {
    calls: totals.calls,
    ok: totals.ok,
    failed: totals.failed,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    totalTokens: totals.totalTokens,
    costUsd: Number(totals.costUsd.toFixed(6)),
    avgMs: totals.calls === 0 ? 0 : Math.round(totals.ms / totals.calls),
    today: { ...todayTotals, costUsd: Number(todayTotals.costUsd.toFixed(6)) },
    byModel: [...byModel.values()].sort((left, right) => right.costUsd - left.costUsd),
    recent,
    price: rates,
  }
}