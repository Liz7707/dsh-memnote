/**
 * Model-backed postmortem for captured tool failures.
 *
 * The deterministic capture path can see *that* a call failed and which call
 * later succeeded; only a model can turn that pair into a sentence another
 * session can reuse. This module owns the prompt, the strict JSON contract, the
 * timeout, and usage collection. It never touches the store.
 *
 * @module dsh-memnote/ai
 */

import { looksSecret, normalizeError } from './extract.js'
import { estimateCost } from './cost.js'

/** Transport purpose carried by every auxiliary request from this plugin. */
export const AI_PURPOSE = 'memnote-summary'

const SYSTEM = [
  '你是 DSH（DeepSeek Harness）的故障复盘助手。',
  '你会收到同一条工具错误的失败样本，以及随后同一工具的成功调用。',
  '只输出一个 JSON 对象，不要 markdown 代码块，不要多余解释：',
  '{"cause":"一句话根因，不超过60字","fix":"可执行解法，不超过120字，写清命令/参数/文件","confidence":0.0到1.0}',
  '规则：',
  '- 只根据给定材料推断，不要编造未出现的命令、文件、参数或错误码。',
  '- 材料不足以确定根因时，confidence 低于 0.5，fix 写“需人工确认”。',
  '- 解法要能直接照做；包含关键命令或参数；不要复述“换个参数再试”。',
].join('\n')

function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Build the exact system/user pair for one record.
 * @param {object} record - memory record with failure and optional success calls.
 * @returns {{system:string,user:string}} prompt pair.
 */
export function buildSummaryPrompt(record) {
  const error = normalizeError(record?.evidence?.quote ?? record?.body ?? '', 800)
  const failedCall = clip(record?.failedCall, 300)
  const successCall = clip(record?.successCall, 300)
  const lines = [
    `工具：${record?.evidence?.tool ?? 'unknown'}`,
    `错误类：${record?.fingerprint ?? '(none)'}`,
    `出现次数：${record?.recurrence ?? 1}`,
    '',
    '最近一次错误：',
    error.length > 0 ? error : '(无文本)',
    '',
    '失败调用：',
    failedCall.length > 0 ? failedCall : '(未记录)',
    '',
    '成功调用：',
    successCall.length > 0 ? successCall : '(未记录；不要猜测修复，fix 写“需人工确认”)',
  ]
  return { system: SYSTEM, user: lines.join('\n') }
}

/**
 * Parse the model's strict JSON contract, tolerating a fenced block or prose
 * around the object. Returns null when no usable object is present.
 * @param {string} text - raw model output.
 * @returns {{cause:string,fix:string,confidence:number,fallback:boolean} | null} parsed summary.
 */
export function parseSummary(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced === null ? raw : fenced[1]
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed
  try {
    parsed = JSON.parse(body.slice(start, end + 1))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const cause = clip(parsed.cause, 120)
  const fix = clip(parsed.fix, 240)
  if (cause.length === 0 || fix.length === 0) return null
  const confidence = Number(parsed.confidence)
  return {
    cause,
    fix,
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5,
    fallback: false,
  }
}

/** Resolve the route to use: explicit config first, then the captured session route. */
function routeOf(config, record) {
  const ai = config?.ai ?? {}
  if (typeof ai.provider === 'string' && ai.provider.length > 0
    && typeof ai.model === 'string' && ai.model.length > 0) {
    return { provider: ai.provider, model: ai.model }
  }
  return record?.route ?? undefined
}

/**
 * Run one auxiliary postmortem call.
 *
 * Never throws: the caller writes the returned outcome to the ledger and keeps
 * the deterministic capture as the fallback when the model is unavailable.
 * @param {object} input - call inputs.
 * @param {object} input.ctx - plugin context exposing `llm`.
 * @param {object} input.record - record being analysed.
 * @param {object} input.config - live config (`ai` fields).
 * @param {string} [input.sessionId] - session that produced the failure.
 * @param {AbortSignal} [input.signal] - external cancellation.
 * @returns {Promise<object>} `{ ok, cause?, fix?, confidence?, usage?, provider?, model?, ms, error?, promptChars? }`.
 */
export async function summarizeRecord({ ctx, record, config, sessionId, signal }) {
  const route = routeOf(config, record)
  if (route === undefined) return { ok: false, error: 'no-route', ms: 0, provider: '', model: '' }
  if (typeof ctx?.llm?.stream !== 'function') return { ok: false, error: 'no-llm', ms: 0, provider: route.provider, model: route.model }
  const { system, user } = buildSummaryPrompt(record)
  const promptChars = system.length + user.length
  if (looksSecret(`${system}\n${user}`)) return { ok: false, error: 'secret', ms: 0, promptChars, provider: route.provider, model: route.model }

  const timeoutMs = Math.max(1000, Math.trunc(Number(config?.ai?.timeoutMs) || 60_000))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  if (signal !== undefined) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', () => controller.abort(), { once: true })
  }

  const started = Date.now()
  let text = ''
  let usage
  let finish
  try {
    const stream = ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens: Math.max(32, Math.trunc(Number(config?.ai?.maxOutputTokens) || 400)),
      purpose: AI_PURPOSE,
      ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk?.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object') usage = chunk.usage
      else if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ms: Date.now() - started,
      promptChars,
      provider: route.provider,
      model: route.model,
    }
  } finally {
    clearTimeout(timer)
  }

  const ms = Date.now() - started
  if (finish !== undefined && finish?.kind !== 'stop') {
    const failure = finish?.failure?.message ?? finish?.kind ?? 'unknown'
    return { ok: false, error: `finish:${String(failure).slice(0, 80)}`, ms, usage, promptChars, provider: route.provider, model: route.model }
  }
  const parsed = parseSummary(text)
  if (parsed === null) {
    return { ok: false, error: 'unparseable', ms, usage, promptChars, provider: route.provider, model: route.model }
  }
  const cost = estimateCost(usage, config?.ai?.price)
  return {
    ok: true,
    ...parsed,
    usage,
    costUsd: cost.totalUsd,
    ms,
    promptChars,
    provider: route.provider,
    model: route.model,
  }
}