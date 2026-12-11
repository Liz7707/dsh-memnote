/**
 * Tool output contracts, kept in a dependency-free module so tests can verify
 * the payload against the schema without loading the Host tool runtime.
 *
 * Every object property that a handler can return must be declared here:
 * the Host validates with `additionalProperties: false`, and an undeclared
 * field (the old `lastGc` bug) makes the whole tool fail.
 *
 * @module dsh-memnote/schemas
 */

export const STATS_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    total: { type: 'integer', required: true },
    confirmed: { type: 'integer', required: true },
    draft: { type: 'integer', required: true },
    archived: { type: 'integer', required: true },
    deprecated: { type: 'integer' },
    tombstones: { type: 'integer' },
    indexChars: { type: 'integer' },
    lastGc: { type: 'integer' },
    file: { type: 'string' },
    projectKey: { type: 'string' },
    aiEnabled: { type: 'boolean' },
    llmCalls: { type: 'integer' },
    llmInputTokens: { type: 'integer' },
    llmOutputTokens: { type: 'integer' },
    llmCostUsd: { type: 'number' },
  },
}

export const ANALYZE_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    id: { type: 'string' },
    cause: { type: 'string' },
    fix: { type: 'string' },
    confidence: { type: 'number' },
    costUsd: { type: 'number' },
    error: { type: 'string' },
  },
}

/**
 * Build the exact `dshmem_stats` payload. Kept pure so a test can prove every
 * returned key is declared by {@link STATS_OUTPUT}.
 * @param {object} input - payload inputs.
 * @param {object} input.base - `store.stats()` result.
 * @param {number} input.indexChars - rendered index length.
 * @param {string} input.projectKey - project isolation key.
 * @param {object} [input.llm] - aggregated ledger (`calls`, `inputTokens`, `outputTokens`, `costUsd`).
 * @param {boolean} [input.aiEnabled] - whether postmortems are enabled.
 * @returns {object} payload matching STATS_OUTPUT.
 */
export function statsPayload({ base, indexChars, projectKey, llm = {}, aiEnabled = false }) {
  return {
    total: base.total,
    confirmed: base.confirmed,
    draft: base.draft,
    archived: base.archived,
    ...(base.deprecated === undefined ? {} : { deprecated: base.deprecated }),
    ...(base.tombstones === undefined ? {} : { tombstones: base.tombstones }),
    indexChars,
    lastGc: base.lastGc ?? 0,
    ...(typeof base.file === 'string' ? { file: base.file } : {}),
    projectKey,
    aiEnabled,
    llmCalls: llm.calls ?? 0,
    llmInputTokens: llm.inputTokens ?? 0,
    llmOutputTokens: llm.outputTokens ?? 0,
    llmCostUsd: llm.costUsd ?? 0,
  }
}