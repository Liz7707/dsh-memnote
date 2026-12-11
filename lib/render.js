/**
 * Rendering: pick what goes on the wall and turn it into a compact index.
 * Pure functions so the selection policy stays testable.
 *
 * @module dsh-memnote/render
 */

import { scoreOf } from './store.js'

const MONTH = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit' })

/** `YYYY-MM` for a record's update time. */
export function monthOf(record) {
  const at = record.updatedAt ?? record.createdAt ?? Date.now()
  return MONTH.format(new Date(at)).slice(0, 7)
}

function titleKey(record) {
  return String(record.title ?? '').toLowerCase().replace(/[\s\p{P}]+/gu, '')
}

/**
 * Rank records for one scope, dedupe near-identical titles, and cut to the
 * character budget.
 * @param {object[]} records - candidate records.
 * @param {object} options - selection options.
 * @param {string} options.projectKey - current project key.
 * @param {number} options.budget - character budget.
 * @param {number} [options.now] - clock override for tests.
 * @returns {{entries: object[], omitted: number}} selected records and drop count.
 */
export function pick(records, { projectKey, budget, now = Date.now() }) {
  const active = records.filter((record) => record.status === 'confirmed' && (record.confidence ?? 0) >= 0.5)
  const seen = new Set()
  const deduped = []
  const ranked = active
    .map((record) => ({ record, score: scoreOf(record) }))
    .sort((left, right) => right.score - left.score)
  for (const item of ranked) {
    const key = titleKey(item.record)
    if (key.length > 0 && seen.has(key)) continue
    if (key.length > 0) seen.add(key)
    deduped.push(item.record)
  }
  const entries = []
  let used = 0
  for (const record of deduped) {
    const line = lineOf(record)
    if (used + line.length + 1 > budget) break
    entries.push(record)
    used += line.length + 1
  }
  return { entries, omitted: deduped.length - entries.length }
}

/** One index line for a record. */
export function lineOf(record) {
  const scopeTag = record.scope === 'user' ? 'user' : 'project'
  const oneLiner = record.oneLiner === undefined || record.oneLiner.length === 0 ? '' : ` — ${record.oneLiner}`
  return `- [${record.title}] (${record.kind}, ${monthOf(record)}, ${scopeTag})${oneLiner}  #${shortId(record.id)}`
}

/** Short readable id (first 8 chars). */
export function shortId(id) {
  return String(id ?? '').slice(0, 8)
}

/**
 * Render the injected index block.
 * @param {object} input - render input.
 * @param {object[]} input.records - all records.
 * @param {string} input.projectKey - current project key.
 * @param {number} input.maxProjectChars - budget for project lines.
 * @param {number} input.maxUserChars - budget for user lines.
 * @param {number} [input.now] - clock override for tests.
 * @returns {{text: string, ids: string[]}} rendered section and injected ids.
 */
export function renderIndex({ records, projectKey, maxProjectChars, maxUserChars, now = Date.now() }) {
  const project = pick(
    records.filter((record) => record.scope === 'project' && record.projectKey === projectKey),
    { projectKey, budget: maxProjectChars, now },
  )
  const user = pick(
    records.filter((record) => record.scope === 'user'),
    { projectKey, budget: maxUserChars, now },
  )
  const ids = [...user.entries, ...project.entries].map((record) => record.id)
  const confirmed = (record) => record.status === 'confirmed' && (record.confidence ?? 0) >= 0.5
  const total = records.filter((record) => confirmed(record) && record.scope === 'user').length
    + records.filter((record) => confirmed(record) && record.scope !== 'user' && record.projectKey === projectKey).length
  if (ids.length === 0) return { text: '', ids: [] }

  const head = `## 记忆索引（自动注入，${ids.length}/${total} 条本项目与用户级；可能过时，与代码或 AGENTS.md 冲突时以后者为准）`
  const userLines = user.entries.map(lineOf)
  const projectLines = project.entries.map(lineOf)
  const parts = [head]
  if (userLines.length > 0) parts.push('**关于你**', ...userLines)
  if (projectLines.length > 0) parts.push('**本项目**', ...projectLines)
  const omitted = user.omitted + project.omitted
  if (omitted > 0) parts.push(`其余 ${omitted} 条未展示：用 \`dshmem_search\` 或 \`dshmem_read\` 取。`)
  parts.push('补充/纠正用 `dshmem_remember`；查找用 `dshmem_search`；详情用 `dshmem_read <id>`。')
  return { text: parts.join('\n'), ids }
}

/**
 * One-line tip appended to a failed tool result.
 * @param {object} record - confirmed lesson.
 * @param {number} [limit] - character budget.
 * @returns {string} tip text.
 */
export function renderTip(record, limit = 200) {
  const resolution = typeof record.resolution === 'string' && record.resolution.trim().length > 0
    ? record.resolution.trim()
    : String(record.body ?? '').replace(/\s+/g, ' ').trim()
  return `\n\n[记忆命中 #${shortId(record.id)}] ${record.title} → ${resolution}`.slice(0, limit)
}