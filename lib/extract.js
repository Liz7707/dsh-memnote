/**
 * Pure extraction helpers: turn a tool result into signals, fingerprints, and
 * short titles. No I/O here so the whole module is unit-testable.
 *
 * @module dsh-memnote/extract
 */

import { createHash } from 'node:crypto'

/** Model-facing text of one result's content blocks. */
export function textOf(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** Whether a result should be treated as a failure worth remembering. */
export function isFailure(result, text = textOf(result)) {
  if (result?.isError === true) return true
  if (/\[exit code:\s*[1-9]\d*\]/i.test(text)) return true
  if (/\bexit code\s*[:=]?\s*[1-9]\d*/i.test(text)) return true
  if (/\[sandbox: [^\]]*denied/i.test(text)) return true
  return false
}

const WINDOWS_PATH = /[A-Za-z]:\\(?:[^\\\s"'<>|]+\\)*[^\\\s"'<>|]*/g
const UNIX_PATH = /(?:^|[\s"'(])(\/(?:[\w.@+-]+\/){2,}[\w.@+-]*)/g
const LINE_SUFFIX = /:\d+(?::\d+)?\b/g
const HEX_ADDR = /\b0x[0-9a-f]{6,}\b/gi
const WHITESPACE = /\s+/g

/**
 * Normalize one error text for comparison and storage.
 * @param {string} text - raw failure text.
 * @param {number} [limit] - maximum characters kept.
 * @returns {string} normalized text.
 */
export function normalizeError(text, limit = 320) {
  let out = String(text ?? '')
  out = out.replace(WINDOWS_PATH, '<path>')
  out = out.replace(UNIX_PATH, ' <path>')
  out = out.replace(LINE_SUFFIX, '')
  out = out.replace(HEX_ADDR, '<addr>')
  out = out.replace(WHITESPACE, ' ').trim()
  return out.slice(0, limit)
}

const SIGNAL_PATTERNS = [
  /\b(E[A-Z]{3,12})\b/g,
  /\bexit code\s*[:=]?\s*(\d+)/gi,
  /\b([A-Z]{2,}_(?:ERROR|FAILED|DENIED|UNAVAILABLE|NOT_FOUND|EXISTS))\b/g,
  /\[(sandbox:[^\]]{1,80})\]/gi,
  /\b(0x[0-9a-fA-F]{6,})\b/g,
  /\b(?:Error|TypeError|SyntaxError|RangeError|ReferenceError):\s*([^\n]{1,120})/g,
]

/**
 * Extract strong, repeatable signals from one failure text.
 * @param {string} text - raw failure text.
 * @returns {string[]} at most 8 signals, deduplicated, stable order.
 */
export function extractSignals(text) {
  const raw = String(text ?? '')
  const found = []
  for (const pattern of SIGNAL_PATTERNS) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(raw)) !== null) {
      // Normalize inside the match too: an Error message usually embeds an
      // absolute path, and keeping it would make the same failure hash
      // differently in every file.
      const value = normalizeError(match[1] ?? match[0], 120).trim()
      if (value.length > 0 && value.length <= 120) found.push(value)
      if (found.length > 24) break
    }
  }
  const normalized = normalizeError(raw, 160)
  if (normalized.length >= 12) found.push(normalized)
  const seen = new Set()
  const out = []
  for (const value of found) {
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
    if (out.length >= 8) break
  }
  return out
}

/**
 * Stable fingerprint for a (tool, signals) pair.
 * @param {string} toolName - tool that failed.
 * @param {string[]} signals - extracted signals.
 * @param {string} [fallbackText] - used when no signal was found.
 * @returns {string} short hex fingerprint.
 */
export function fingerprintOf(toolName, signals, fallbackText = '') {
  const material = signals.length > 0
    ? signals.map((item) => item.toLowerCase()).sort().join('\n')
    : normalizeError(fallbackText, 200)
  return createHash('sha1').update(`${toolName}\n${material}`).digest('hex').slice(0, 16)
}

/** Stable digest of a call's arguments, ignoring key order. */
export function digestArgs(args) {
  let json
  try {
    json = stableJson(args)
  } catch {
    json = String(args)
  }
  return createHash('sha1').update(json).digest('hex').slice(0, 12)
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
}

const TIP_MARKER = '\n\n[记忆命中 #'

/**
 * Remove a previously appended memory tip from a tool result.
 *
 * The `tools/result` observer runs after `tools/post-execute`, so the result it
 * sees already contains our own tip. Capturing that text again would produce a
 * new fingerprint on every push and grow the store without bound.
 * @param {string} text - raw result text.
 * @returns {string} text without the tip block.
 */
export function stripTip(text) {
  const value = String(text ?? '')
  const index = value.indexOf(TIP_MARKER)
  return index < 0 ? value : value.slice(0, index)
}

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[bap]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

/**
 * Detect obvious credentials before persisting text.
 * @param {string} text - candidate body/title.
 * @returns {boolean} whether a secret-like token was found.
 */
export function looksSecret(text) {
  const value = String(text ?? '')
  return SECRET_PATTERNS.some((pattern) => pattern.test(value))
}

/**
 * Build a short title from a failure text.
 * @param {string} text - raw failure text.
 * @param {number} [limit] - maximum characters.
 * @returns {string} one-line title.
 */
export function titleFrom(text, limit = 48) {
  const normalized = normalizeError(text, 200)
  const cleaned = normalized
    .replace(/^(error|failed|failure)[:：]\s*/i, '')
    .trim()
  const cut = cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned
  return cut.length > 0 ? cut : 'tool failure'
}