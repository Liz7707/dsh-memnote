/**
 * Model-facing tools: search, read, remember, forget, stats, analyze, report.
 *
 * Output schemas follow the value-schema DSL: explicit
 * `additionalProperties`, and requiredness expressed per property with
 * `required: true` (never an array).
 *
 * @module dsh-memnote/tools
 */

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { looksSecret } from './extract.js'
import { computeMetrics, readAudit } from './metrics.js'
import { shortId } from './render.js'
import { ANALYZE_OUTPUT, STATS_OUTPUT, statsPayload } from './schemas.js'
import { visibleToModel } from './scope.js'
import { renderReport } from './report.js'

const SEARCH_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hits: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          status: { type: 'string', required: true },
          score: { type: 'number' },
          oneLiner: { type: 'string' },
        },
      },
    },
  },
}

const READ_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    found: { type: 'boolean', required: true },
    id: { type: 'string' },
    title: { type: 'string' },
    kind: { type: 'string' },
    status: { type: 'string' },
    body: { type: 'string' },
    oneLiner: { type: 'string' },
    signals: { type: 'array', items: { type: 'string' } },
    updatedAt: { type: 'integer' },
  },
}

const REMEMBER_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    status: { type: 'string', required: true },
    note: { type: 'string' },
  },
}

const FORGET_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    removed: { type: 'boolean', required: true },
    note: { type: 'string' },
  },
}

const REPORT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    confirmed: { type: 'integer', required: true },
    avgChars: { type: 'integer', required: true },
    efficacyPct: { type: 'integer' },
  },
}

function textBlock(text) {
  return [{ type: 'text', text }]
}

/** Split a query into lowercase terms, adding CJK bigrams for Chinese. */
export function termsOf(query) {
  const normalized = String(query ?? '').toLowerCase().trim()
  if (normalized.length === 0) return []
  const terms = new Set(normalized.split(/[\s,，。;；、]+/).filter((term) => term.length > 0))
  const cjk = normalized.replace(/[^\u4e00-\u9fff]+/g, ' ')
  for (const run of cjk.split(/\s+/)) {
    if (run.length >= 2) {
      for (let index = 0; index + 1 < run.length; index += 1) terms.add(run.slice(index, index + 2))
    }
  }
  return [...terms].slice(0, 24)
}

function scoreRecord(record, terms) {
  const title = String(record.title ?? '').toLowerCase()
  const oneLiner = String(record.oneLiner ?? '').toLowerCase()
  const body = String(record.body ?? '').toLowerCase()
  const signals = (record.signals ?? []).join(' ').toLowerCase()
  let score = 0
  for (const term of terms) {
    if (title.includes(term)) score += 3
    if (oneLiner.includes(term)) score += 2
    if (body.includes(term)) score += 2
    if (signals.includes(term)) score += 3
  }
  if (record.status === 'confirmed') score += 1
  return score
}

/**
 * Resolve an id or a unique short prefix. Returns `undefined` for a prefix that
 * matches more than one record, so callers never act on an arbitrary guess.
 */
export function resolveId(records, raw) {
  const id = String(raw ?? '').trim()
  if (id.length < 4) return undefined
  const exact = records.find((record) => record.id === id)
  if (exact !== undefined) return exact
  const matches = records.filter((record) => record.id.startsWith(id))
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * Build the tools for one plugin instance.
 * @param {object} options - wiring.
 * @param {object} options.store - loaded Store.
 * @param {object} options.config - normalized config with projectKeyFor/enforceCaps.
 * @returns {object[]} tool definitions.
 */
export function makeTools({ store, config }) {
  const search = defineTool({
    name: 'dshmem_search',
    description:
      'Search cross-session memory (project facts, decisions, and lessons from past tool failures) before re-deriving something the user already explained or already hit. Returns ids for dshmem_read.',
    parameters: {
      query: { type: 'string', required: true, description: 'What to look for. Can be an error message, a topic, or a question.' },
      kind: { type: 'string', description: 'Optional kind filter: fact, decision, lesson, preference, reference.' },
      limit: { type: 'number', description: 'Maximum hits, default 8, max 20.' },
      allProjects: { type: 'boolean', description: 'Search every project instead of the current one. Default false.' },
    },
    output: {
      schema: SEARCH_OUTPUT,
      render: (_args, value) => textBlock(
        value.hits.length === 0
          ? 'No memory matched in this project. Nothing was remembered about this yet.'
          : value.hits.map((hit) => `- #${shortId(hit.id)} [${hit.kind}/${hit.status}] ${hit.title}${hit.oneLiner === undefined ? '' : ` — ${hit.oneLiner}`}`).join('\n'),
      ),
    },
    async execute(args, exec) {
      const terms = termsOf(args.query)
      const limit = Math.min(Math.max(1, Math.trunc(Number(args.limit ?? 8)) || 8), 20)
      const kind = typeof args.kind === 'string' && args.kind.length > 0 ? args.kind : undefined
      const projectKey = config.projectKeyFor(exec)
      const allProjects = args.allProjects === true
      const hits = store.all()
        .filter((record) => visibleToModel(record, projectKey, allProjects))
        .filter((record) => kind === undefined || record.kind === kind)
        .map((record) => ({ record, score: scoreRecord(record, terms) }))
        .filter((item) => item.score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, limit)
        .map(({ record, score }) => ({
          id: record.id,
          title: record.title,
          kind: record.kind,
          status: record.status,
          score,
          ...(record.oneLiner === undefined || record.oneLiner.length === 0 ? {} : { oneLiner: record.oneLiner }),
        }))
      return { hits }
    },
  })

  const read = defineTool({
    name: 'dshmem_read',
    description: 'Read one memory record by id (from dshmem_search or the injected index). Returns the full body, its source evidence, and how often it was used.',
    parameters: {
      id: { type: 'string', required: true, description: 'Record id, or the 8-character short id from the index.' },
      allProjects: { type: 'boolean', description: 'Allow reading a record from another project. Default false.' },
    },
    output: {
      schema: READ_OUTPUT,
      render: (_args, value) => textBlock(
        value.found
          ? [
            `#${shortId(value.id)} [${value.kind}/${value.status}] ${value.title}`,
            ...(value.oneLiner === undefined || value.oneLiner.length === 0 ? [] : [value.oneLiner]),
            '',
            value.body ?? '',
            ...(Array.isArray(value.signals) && value.signals.length > 0 ? ['', `signals: ${value.signals.join(' | ')}`] : []),
            `updated: ${value.updatedAt === undefined ? '?' : new Date(value.updatedAt).toISOString().slice(0, 10)}`,
          ].join('\n')
          : `No record with id ${String(value.id ?? '')}.`,
      ),
    },
    async execute(args, exec) {
      const raw = String(args.id ?? '').trim()
      const record = resolveId(store.all(), raw)
      if (record === undefined) return { found: false, id: raw }
      const projectKey = config.projectKeyFor(exec)
      if (!visibleToModel(record, projectKey, args.allProjects === true)) {
        return { found: false, id: raw }
      }
      return {
        found: true,
        id: record.id,
        title: record.title,
        kind: record.kind,
        status: record.status,
        body: record.body,
        ...(record.oneLiner === undefined ? {} : { oneLiner: record.oneLiner }),
        signals: record.signals ?? [],
        updatedAt: record.updatedAt,
      }
    },
  })

  const remember = defineTool({
    name: 'dshmem_remember',
    description:
      'Save a durable memory the user asked for, or one that will matter in a later session. Use scope=project for repository facts and scope=user for personal preferences. Do not store secrets, guesses, or anything derivable from the code.',
    parameters: {
      title: { type: 'string', required: true, description: 'One-line statement, <= 80 characters, imperative.' },
      body: { type: 'string', required: true, description: 'Why it matters, how it was verified, and any command or path involved.' },
      kind: { type: 'string', description: 'fact, decision, lesson, preference, or reference. Default fact.' },
      scope: { type: 'string', description: 'project (default) or user.' },
      oneLiner: { type: 'string', description: 'Optional <= 100 character detail line for the index.' },
    },
    output: {
      schema: REMEMBER_OUTPUT,
      render: (_args, value) => textBlock(`Saved as #${shortId(value.id)} (${value.status}). ${value.note ?? ''}`.trim()),
    },
    async execute(args, exec) {
      const title = String(args.title ?? '').trim()
      const body = String(args.body ?? '').trim()
      if (title.length === 0) throw new Error('title is required')
      if (looksSecret(`${title}\n${body}`)) throw new Error('refusing to store something that looks like a credential; remove the secret and retry')
      const kind = ['fact', 'decision', 'lesson', 'preference', 'reference'].includes(args.kind) ? args.kind : 'fact'
      const scope = args.scope === 'user' ? 'user' : 'project'
      const record = store.add({
        kind,
        scope,
        projectKey: scope === 'project' ? config.projectKeyFor(exec) : undefined,
        title: title.slice(0, 80),
        oneLiner: String(args.oneLiner ?? '').slice(0, 100),
        body: body.slice(0, config.maxBodyChars),
        resolutionSource: 'manual',
        status: 'confirmed',
        confidence: 0.9,
        evidence: { sessionId: exec?.agent?.session?.id },
      })
      const archived = config.enforceCaps(store)
      await store.save()
      config.audit?.({ event: 'remember', id: record.id, title: record.title, scope })
      return {
        id: record.id,
        status: record.status,
        note: `Takes effect in the next session (this session's index is frozen).${archived.length > 0 ? ` ${archived.length} lowest-scoring memory archived to stay under the cap.` : ''}`,
      }
    },
  })

  const forget = defineTool({
    name: 'dshmem_forget',
    description: 'Delete one memory when the user says it is wrong or obsolete. The body is destroyed; only an audit tombstone (id, hash, reason) remains.',
    parameters: {
      id: { type: 'string', required: true, description: 'Record id or short id.' },
      reason: { type: 'string', description: 'Why it is being deleted: wrong, obsolete, duplicate, or secret.' },
    },
    output: {
      schema: FORGET_OUTPUT,
      render: (_args, value) => textBlock(value.removed ? `Removed. ${value.note ?? ''}`.trim() : 'No record matched that id.'),
    },
    async execute(args) {
      const raw = String(args.id ?? '').trim()
      const record = resolveId(store.all(), raw)
      if (record === undefined) {
        throw new Error(`no unique record matches "${raw}"; use a longer id prefix or the full id`)
      }
      const reason = ['wrong', 'obsolete', 'duplicate', 'secret', 'user'].includes(args.reason) ? args.reason : 'user'
      store.tombstone(record.id, reason)
      await store.save()
      return { removed: true, note: `Only ${String(record.title).slice(0, 40)} was deleted; the tombstone keeps no body.` }
    },
  })

  const reportTool = defineTool({
    name: 'dshmem_report',
    description: 'Generate a self-contained HTML dashboard for the memory store (counts, injection cost, push efficacy, recurrence, duplicate instructions, AI token cost) and return its path. Read-only: it never changes memory.',
    parameters: {},
    output: {
      schema: REPORT_OUTPUT,
      render: (_args, value) => textBlock(
        `报告已生成：${value.path}\n记忆 ${value.confirmed} 条 · 平均注入 ${value.avgChars} 字/次 · 推送有效率 ${value.efficacyPct < 0 ? '—' : `${value.efficacyPct}%`}`,
      ),
    },
    async execute() {
      const events = await readAudit(config.auditFile)
      const metrics = computeMetrics({
        records: store.all(),
        events,
        budgetChars: config.budgetChars,
        llmEvents: typeof config.llmEvents === 'function' ? await config.llmEvents() : [],
        price: config.price,
      })
      const html = renderReport({ metrics, records: store.all(), storeFile: store.file })
      await mkdir(path.dirname(config.reportPath), { recursive: true })
      await writeFile(config.reportPath, html, 'utf8')
      return {
        path: config.reportPath,
        confirmed: metrics.totals.confirmed,
        avgChars: metrics.cost.avgChars,
        efficacyPct: metrics.push.efficacy === null ? -1 : Math.round(metrics.push.efficacy * 100),
      }
    },
  })

  const stats = defineTool({
    name: 'dshmem_stats',
    description: 'Report memory store size, status counts, index size, last GC, the project isolation key, and AI-call tokens/cost. Use it to check whether memory is actually accumulating and what it costs.',
    parameters: {},
    output: {
      schema: STATS_OUTPUT,
      render: (_args, value) => textBlock(
        [
          `total ${value.total} · confirmed ${value.confirmed} · draft ${value.draft} · archived ${value.archived}`,
          `index chars ${value.indexChars ?? 0} · tombstones ${value.tombstones ?? 0} · last GC ${value.lastGc === 0 ? 'never' : new Date(value.lastGc).toISOString().slice(0, 10)}`,
          `AI calls ${value.llmCalls ?? 0} · tokens ${(value.llmInputTokens ?? 0) + (value.llmOutputTokens ?? 0)} · est $${(value.llmCostUsd ?? 0).toFixed(4)}`,
          `project key ${value.projectKey ?? '(unknown)'}`,
          `file ${value.file ?? ''}`,
        ].join('\n'),
      ),
    },
    async execute(_args, exec) {
      const base = store.stats()
      const llm = typeof config.llmSummary === 'function' ? await config.llmSummary() : {}
      return statsPayload({
        base,
        indexChars: config.indexCharsFor(exec),
        projectKey: config.projectKeyFor(exec),
        llm,
        aiEnabled: config.aiEnabled === true,
      })
    },
  })

  const analyze = defineTool({
    name: 'dshmem_analyze',
    description: 'Run one model-backed postmortem for a captured lesson and write the cause/fix back to it. Costs one auxiliary LLM call; the call is recorded in llm.jsonl.',
    parameters: {
      id: { type: 'string', required: true, description: 'Record id or 8-character short id.' },
    },
    output: {
      schema: ANALYZE_OUTPUT,
      render: (_args, value) => textBlock(value.ok
        ? `已复盘 ${value.cause}\n解法：${value.fix}\n置信度 ${Math.round((value.confidence ?? 0) * 100)}% · 成本 $${(value.costUsd ?? 0).toFixed(4)}`
        : `复盘未完成：${value.error ?? 'unknown'}`),
    },
    async execute(args, exec) {
      if (typeof config.analyze !== 'function') throw new Error('AI 复盘未启用')
      const raw = String(args.id ?? '').trim()
      const record = resolveId(store.all(), raw)
      if (record === undefined) throw new Error(`no unique record matches "${raw}"; use a longer id prefix or the full id`)
      return config.analyze(record, exec)
    },
  })

  return [search, read, remember, forget, stats, analyze, reportTool]
}