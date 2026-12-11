/**
 * dsh-memnote: cross-session memory for DeepSeek Harness.
 *
 * Pieces, one row:
 *  - a per-agent index section frozen when the agent is created, so the prompt
 *    prefix stays byte-stable for the whole session (KV-cache friendly);
 *  - deterministic capture: a tool failure becomes a draft lesson keyed by its
 *    error *class*; a later success of the same tool stores the failed ->
 *    succeeded command pair, and a class that recurs is confirmed;
 *  - optional model postmortem: a recurring class with a known success sample
 *    gets one auxiliary call producing a cause + fix, with usage written to
 *    llm.jsonl so the running cost stays countable;
 *  - failure-time push: a confirmed lesson is appended to the failing tool
 *    result, so the model sees the fix in the same step.
 *
 * @module dsh-memnote
 */

import { appendFile, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { summarizeRecord } from './lib/ai.js'
import { runGc } from './lib/control.js'
import { aggregateLlm, appendLlmEvent, estimateCost, normalizePrice, readLlmEvents } from './lib/cost.js'
import { classFingerprintOf, cleanTitle, commandSummaryOf, digestArgs, extractSignals, fingerprintOf, isFailure, isUserDecision, looksSecret, stripTip, textOf } from './lib/extract.js'
import { shouldAutoRun } from './lib/gc.js'
import { readAudit } from './lib/metrics.js'
import { renderIndex, renderTip, shortId } from './lib/render.js'
import { createPanelHandler, writeReport } from './lib/server.js'
import { defaultStoreDir, projectKeyOfSync, Store } from './lib/store.js'
import { makeTools } from './lib/tools.js'

export const name = 'memnote'

export const inject = ['tools', 'systemPrompt', 'webServer', 'connection', 'llm']

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('Master switch; when false nothing is injected, captured, or pushed.'),
  maxIndexChars: Schema.natural().min(200).max(8000).default(600).description('Character budget for the project part of the injected index.'),
  maxUserChars: Schema.natural().min(0).max(2000).default(200).description('Character budget for the user-scope part of the index.'),
  maxBodyChars: Schema.natural().min(80).max(2000).default(400).description('Stored body length per record.'),
  promptHint: Schema.boolean().default(true).description('Inject the short static usage hint for the dshmem_* tools.'),
  autoCapture: Schema.boolean().default(true).description('Capture tool failures as draft lessons without calling a model.'),
  pushOnFailure: Schema.boolean().default(true).description('Append a confirmed lesson to a failing tool result.'),
  projectCap: Schema.natural().min(10).max(2000).default(300).description('Confirmed records per project before the lowest-scoring one is archived.'),
  userCap: Schema.natural().min(10).max(500).default(100).description('Confirmed user-scope records before archiving.'),
  storeDir: Schema.string().default('').description('Override the data directory (default $DSH_HOME/dsh-memnote).'),
  gcPolicy: Schema.string().default('standard').description('Lifecycle tier: conservative, standard, or aggressive.'),
  gcAuto: Schema.boolean().default(true).description('Run GC automatically once a threshold is met (weekly, or +40 records).'),
  aiEnabled: Schema.boolean().default(true).description('Allow model-backed postmortems. Off = deterministic capture only.'),
  aiAuto: Schema.boolean().default(true).description('Run a postmortem automatically when an error class recurs and a successful call is known.'),
  aiProvider: Schema.string().default('').description('Optional provider override; defaults to the session route that captured the failure.'),
  aiModel: Schema.string().default('').description('Optional model override; must be set together with aiProvider.'),
  aiMinRecurrence: Schema.natural().min(1).max(10).default(2).description('Occurrences before a class is worth a paid postmortem.'),
  aiMaxCallsPerDay: Schema.natural().min(0).max(500).default(30).description('Hard daily cap on auxiliary calls (0 disables).'),
  aiMaxTokensPerDay: Schema.natural().min(0).max(5_000_000).default(200_000).description('Hard daily cap on input+output tokens.'),
  aiMaxOutputTokens: Schema.natural().min(64).max(2000).default(400).description('Per-call output cap.'),
  aiTimeoutMs: Schema.natural().min(1000).max(120_000).default(60_000).description('Per-call deadline.'),
  aiPriceInputPerM: Schema.number().min(0).default(0.27).description('USD per 1M cache-miss input tokens.'),
  aiPriceOutputPerM: Schema.number().min(0).default(1.1).description('USD per 1M output tokens.'),
  aiPriceCacheReadPerM: Schema.number().min(0).default(0.07).description('USD per 1M cache-hit input tokens.'),
})

const HINT = [
  '## 跨会话记忆（dshmem）',
  '- 用户说"记住/以后都用"时：调用 `dshmem_remember`，项目约定用 scope=project，个人偏好用 scope=user。',
  '- 做以前做过的任务前：先 `dshmem_search`，别重新踩同一个坑。',
  '- 工具失败结果里出现 `[记忆命中 #…]` 时：按它给出的解法做，别重复试错。',
  '- 记忆可能过时；与代码或 AGENTS.md 冲突时以代码为准，并用 `dshmem_forget` 删掉错的。',
].join('\n')

const MAX_TRACKED_SESSIONS = 200

function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const number = (value, fallback, min, max) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(parsed)))
  }
  return {
    enabled: raw.enabled !== false,
    maxIndexChars: number(raw.maxIndexChars, 600, 200, 8000),
    maxUserChars: number(raw.maxUserChars, 200, 0, 2000),
    maxBodyChars: number(raw.maxBodyChars, 400, 80, 2000),
    promptHint: raw.promptHint !== false,
    autoCapture: raw.autoCapture !== false,
    pushOnFailure: raw.pushOnFailure !== false,
    projectCap: number(raw.projectCap, 300, 10, 2000),
    userCap: number(raw.userCap, 100, 10, 500),
    storeDir: typeof raw.storeDir === 'string' && raw.storeDir.trim().length > 0 ? raw.storeDir.trim() : defaultStoreDir(),
    gcPolicy: ['conservative', 'standard', 'aggressive'].includes(raw.gcPolicy) ? raw.gcPolicy : 'standard',
    gcAuto: raw.gcAuto !== false,
    ai: {
      enabled: raw.aiEnabled !== false,
      auto: raw.aiAuto !== false,
      provider: typeof raw.aiProvider === 'string' ? raw.aiProvider.trim() : '',
      model: typeof raw.aiModel === 'string' ? raw.aiModel.trim() : '',
      minRecurrence: number(raw.aiMinRecurrence, 2, 1, 10),
      maxCallsPerDay: number(raw.aiMaxCallsPerDay, 30, 0, 500),
      maxTokensPerDay: number(raw.aiMaxTokensPerDay, 200_000, 0, 5_000_000),
      maxOutputTokens: number(raw.aiMaxOutputTokens, 400, 64, 2000),
      timeoutMs: number(raw.aiTimeoutMs, 60_000, 1000, 120_000),
      price: normalizePrice({
        inputPerM: Number(raw.aiPriceInputPerM),
        outputPerM: Number(raw.aiPriceOutputPerM),
        cacheReadPerM: Number(raw.aiPriceCacheReadPerM),
      }),
    },
  }
}

function sessionOf(payloadOrExec) {
  return payloadOrExec?.agent?.session
}

function cwdOf(payloadOrExec) {
  const session = sessionOf(payloadOrExec)
  const fromHeader = session?.header?.cwd
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
  const fromMeta = session?.meta?.cwd
  if (typeof fromMeta === 'string' && fromMeta.length > 0) return fromMeta
  return process.cwd()
}

/**
 * Activate the row.
 * @param {object} ctx - plugin context.
 * @param {object} [config] - validated row config.
 * @returns {Promise<void>} after the store loads and registrations settle.
 */
export async function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const logger = ctx.logger
  if (!cfg.enabled) {
    logger?.info?.('dsh-memnote: disabled by config')
    return
  }

  const store = new Store({
    dir: cfg.storeDir,
    projectCap: cfg.projectCap,
    userCap: cfg.userCap,
    maxBodyChars: cfg.maxBodyChars,
  })
  await store.load()

  const settingsFile = path.join(cfg.storeDir, 'settings.json')
  try {
    const overrides = JSON.parse(await readFile(settingsFile, 'utf8'))
    for (const key of ['autoCapture', 'pushOnFailure', 'promptHint']) {
      if (typeof overrides?.[key] === 'boolean') cfg[key] = overrides[key]
    }
    if (typeof overrides?.aiEnabled === 'boolean') cfg.ai.enabled = overrides.aiEnabled
    if (typeof overrides?.aiAuto === 'boolean') cfg.ai.auto = overrides.aiAuto
    for (const key of ['maxIndexChars', 'maxUserChars', 'projectCap', 'userCap']) {
      if (Number.isFinite(overrides?.[key])) cfg[key] = Math.trunc(overrides[key])
    }
    if (['conservative', 'standard', 'aggressive'].includes(overrides?.gcPolicy)) cfg.gcPolicy = overrides.gcPolicy
    if (typeof overrides?.gcAuto === 'boolean') cfg.gcAuto = overrides.gcAuto
  } catch {
    // No overrides yet.
  }

  const persistConfig = async (live) => {
    const payload = {
      autoCapture: live.autoCapture,
      pushOnFailure: live.pushOnFailure,
      promptHint: live.promptHint,
      maxIndexChars: live.maxIndexChars,
      maxUserChars: live.maxUserChars,
      projectCap: live.projectCap,
      userCap: live.userCap,
      gcPolicy: live.gcPolicy,
      gcAuto: live.gcAuto,
      aiEnabled: live.ai?.enabled,
      aiAuto: live.ai?.auto,
    }
    await mkdir(cfg.storeDir, { recursive: true })
    await writeFile(settingsFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  }

  const auditFile = path.join(cfg.storeDir, 'audit.jsonl')
  const audit = (entry) => {
    void (async () => {
      try {
        await mkdir(cfg.storeDir, { recursive: true })
        await appendFile(auditFile, `${JSON.stringify({ at: Date.now(), ...entry })}\n`, 'utf8')
      } catch {
        // Audit is best-effort; never surface it to the model.
      }
    })()
  }

  const persist = async () => {
    await store.save()
    if (store.lastError) {
      logger?.warn?.(`dsh-memnote: saving memory failed: ${store.lastError instanceof Error ? store.lastError.message : String(store.lastError)}`)
    }
  }

  const keyCache = new Map()
  const projectKeyFor = (source) => {
    const cwd = cwdOf(source)
    if (keyCache.has(cwd)) return keyCache.get(cwd)
    let key
    try {
      key = projectKeyOfSync(cwd)
    } catch {
      key = cwd
    }
    if (keyCache.size > 200) keyCache.clear()
    keyCache.set(cwd, key)
    return key
  }

  const indexFor = (source) => renderIndex({
    records: store.all(),
    projectKey: projectKeyFor(source),
    maxProjectChars: cfg.maxIndexChars,
    maxUserChars: cfg.maxUserChars,
  })

  const aiQueue = []
  let aiRunning = false
  let disposed = false

  const routeOf = (exec) => {
    try {
      const route = sessionOf(exec)?.requestHeader?.()?.config
      if (typeof route?.provider === 'string' && route.provider.length > 0
        && typeof route?.model === 'string' && route.model.length > 0) {
        return { provider: route.provider, model: route.model }
      }
    } catch {
      // Older hosts may not expose requestHeader; config-only routes still work.
    }
    return undefined
  }

  const applyAiResult = async (record, result, sessionId) => {
    const usage = result.usage ?? {}
    const costUsd = Number.isFinite(result.costUsd) ? result.costUsd : estimateCost(usage, cfg.ai.price).totalUsd
    await appendLlmEvent(cfg.storeDir, {
      ok: result.ok === true,
      ...(result.ok === true ? {} : { error: result.error }),
      recordId: record.id,
      provider: result.provider,
      model: result.model,
      purpose: 'memnote-summary',
      ms: result.ms,
      promptChars: result.promptChars,
      usage,
      costUsd,
      sessionId,
    })
    if (result.ok !== true) {
      audit({ event: 'ai-fail', id: record.id, error: result.error })
      return { ok: false, id: record.id, error: result.error, costUsd }
    }
    const current = store.byId(record.id)
    if (current === undefined) return { ok: false, id: record.id, error: 'gone', costUsd }
    current.title = String(result.cause).slice(0, 80)
    current.oneLiner = String(result.fix).slice(0, 100)
    current.resolution = String(result.fix).slice(0, 300)
    current.resolutionSource = 'ai'
    current.confidence = Math.max(current.confidence ?? 0.6, 0.8)
    current.body = [
      `症状：${String(current.evidence?.quote ?? '').replace(/\s+/g, ' ').slice(0, 160)}`,
      `根因：${result.cause}`,
      `解法：${result.fix}`,
    ].join('\n').slice(0, cfg.maxBodyChars)
    current.ai = {
      model: result.model,
      provider: result.provider,
      at: Date.now(),
      tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
      costUsd,
      confidence: result.confidence,
    }
    current.updatedAt = Date.now()
    if (current.recurrence >= cfg.ai.minRecurrence && result.confidence >= 0.5) {
      current.status = 'confirmed'
      current.confidence = Math.max(current.confidence, 0.8)
    }
    await persist()
    audit({ event: 'ai-summary', id: current.id, tokens: current.ai.tokens, costUsd, confidence: result.confidence })
    return { ok: true, id: current.id, cause: result.cause, fix: result.fix, confidence: result.confidence, costUsd }
  }

  const runAnalysis = async (record, route, sessionId, { force = false } = {}) => {
    if (!cfg.ai.enabled) return { ok: false, id: record.id, error: 'disabled' }
    if (disposed) return { ok: false, id: record.id, error: 'disposed' }
    const effective = route ?? record.route
      ?? (cfg.ai.provider.length > 0 ? { provider: cfg.ai.provider, model: cfg.ai.model } : undefined)
    if (effective === undefined) {
      audit({ event: 'ai-skip', id: record.id, reason: 'no-route' })
      return { ok: false, id: record.id, error: 'no-route' }
    }
    if (!force) {
      const totals = aggregateLlm(await readLlmEvents(cfg.storeDir), { price: cfg.ai.price })
      if (totals.today.calls >= cfg.ai.maxCallsPerDay || totals.today.tokens >= cfg.ai.maxTokensPerDay) {
        audit({ event: 'ai-skip', id: record.id, reason: 'daily-cap', calls: totals.today.calls, tokens: totals.today.tokens })
        return { ok: false, id: record.id, error: 'daily-cap' }
      }
    }
    const result = await summarizeRecord({ ctx, record, config: { ai: cfg.ai }, sessionId })
    return applyAiResult(record, result, sessionId)
  }

  const drainAi = async () => {
    if (aiRunning || disposed) return
    aiRunning = true
    try {
      while (aiQueue.length > 0 && !disposed) {
        const job = aiQueue.shift()
        const record = store.byId(job.id)
        if (record === undefined || record.status === 'deprecated') continue
        await runAnalysis(record, job.route, job.sessionId)
      }
    } finally {
      aiRunning = false
    }
  }

  const enqueueAi = (record, route, sessionId) => {
    if (!cfg.ai.enabled || !cfg.ai.auto || disposed) return
    if (record.resolutionSource === 'ai') return
    if (cfg.ai.provider.length === 0 && route === undefined && record.route === undefined) return
    if (aiQueue.some((job) => job.id === record.id)) return
    aiQueue.push({ id: record.id, route, sessionId })
    void drainAi()
  }

  const analyzeRecord = async (record, exec) => runAnalysis(record, routeOf(exec) ?? record.route, sessionOf(exec)?.id, { force: true })

  const toolConfig = {
    get maxBodyChars() { return cfg.maxBodyChars },
    projectKeyFor,
    indexCharsFor: (source) => indexFor(source).text.length,
    enforceCaps: (target) => target.enforceCaps(),
    audit,
    auditFile,
    reportPath: path.join(cfg.storeDir, 'report.html'),
    get budgetChars() { return cfg.maxIndexChars + cfg.maxUserChars },
    aiEnabled: cfg.ai.enabled,
    get price() { return cfg.ai.price },
    llmEvents: () => readLlmEvents(cfg.storeDir),
    llmSummary: async () => aggregateLlm(await readLlmEvents(cfg.storeDir), { price: cfg.ai.price }),
    analyze: analyzeRecord,
  }

  for (const definition of makeTools({ store, config: toolConfig })) ctx.tools.register(definition)

  if (cfg.promptHint) {
    ctx.systemPrompt.section({ name: 'dshmem:hint', order: 3900, text: HINT, interpolate: false })
  }

  const indexForPanel = () => {
    const key = store.state.meta?.lastProjectKey ?? projectKeyOfSync(process.cwd())
    return renderIndex({
      records: store.all(),
      projectKey: key,
      maxProjectChars: cfg.maxIndexChars,
      maxUserChars: cfg.maxUserChars,
    })
  }

  const isAllowed = (req) => {
    try {
      const connection = ctx.connection
      if (typeof connection?.admit === 'function') {
        const verdict = connection.admit(req)
        return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
      }
      if (typeof connection?.requestRejection === 'function') {
        return connection.requestRejection(req) === undefined
      }
    } catch {
      return false
    }
    return false
  }

  const panelHandler = createPanelHandler({
    store,
    config: cfg,
    indexForPanel,
    persistConfig,
    report: () => writeReport({ store, config: cfg, dir: cfg.storeDir }),
    isAllowed,
    dir: cfg.storeDir,
    auditFile,
    policy: () => cfg.gcPolicy,
    caps: () => ({ projectCap: cfg.projectCap, userCap: cfg.userCap }),
    onReject: (info) => audit({ event: 'panel-reject', ...info }),
  })
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/memory-panel', handler: panelHandler }),
    'dshmem.panel',
  )

  if (cfg.gcAuto) {
    const tick = async () => {
      try {
        const events = await readAudit(auditFile)
        const latestChars = events.reduce((value, event) => (
          event?.event === 'inject' && Number.isFinite(event.chars) ? Number(event.chars) : value
        ), 0)
        const lastGc = store.state.meta?.lastGc ?? 0
        const recordsSinceGc = store.all().filter((record) => (record.updatedAt ?? 0) > lastGc).length
        const decision = shouldAutoRun({
          records: store.all(),
          events,
          lastGc,
          budgetChars: cfg.maxIndexChars + cfg.maxUserChars,
          latestChars,
          recordsSinceGc,
        })
        if (!decision.due) return
        const report = await runGc({
          store,
          dir: cfg.storeDir,
          dryRun: false,
          policy: cfg.gcPolicy,
          caps: { projectCap: cfg.projectCap, userCap: cfg.userCap },
        })
        audit({ event: 'gc-auto', applied: report.applied, sealed: report.sealed.length, sessions: decision.sessions })
      } catch (error) {
        logger?.warn?.(`dsh-memnote: auto GC failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const timer = setInterval(() => { void tick() }, 60 * 60 * 1000)
    timer.unref?.()
    ctx.effect(() => () => clearInterval(timer), 'dshmem.gcTimer')
  }

  // Per-agent, frozen at creation: the whole session reuses one byte-identical
  // section, so the system prompt never changes mid-session.
  const snapshotDir = path.join(cfg.storeDir, 'snapshots')
  const writeSnapshot = async (sessionId, agentId, text) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || text.length === 0) return undefined
    try {
      await mkdir(snapshotDir, { recursive: true })
      const file = path.join(snapshotDir, `${sessionId.replace(/[^\w.-]/g, '_')}.txt`)
      await writeFile(file, text, 'utf8')
      const entries = await readdir(snapshotDir)
      if (entries.length > 100) {
        const stats = await Promise.all(entries.map(async (name) => ({
          name,
          at: (await stat(path.join(snapshotDir, name))).mtimeMs,
        })))
        for (const entry of stats.sort((left, right) => left.at - right.at).slice(0, stats.length - 100)) {
          await unlink(path.join(snapshotDir, entry.name)).catch(() => {})
        }
      }
      return file
    } catch {
      return undefined
    }
  }

  ctx.on('agent/created', async (payload) => {
    try {
      const agent = payload?.agent
      if (agent === undefined || agent?.ctx === undefined) return
      const rendered = indexFor(payload)
      const projectKey = projectKeyFor(payload)
      const projectKeyChanged = store.state.meta?.lastProjectKey !== projectKey
      if (projectKeyChanged) store.state.meta = { ...(store.state.meta ?? {}), lastProjectKey: projectKey }
      agent.ctx.systemPrompt.section({
        name: 'dshmem:index',
        order: 4000,
        text: rendered.text,
        interpolate: false,
      })
      const snapshot = await writeSnapshot(sessionOf(payload)?.id, agent.id, rendered.text)
      if (rendered.ids.length > 0) {
        // Injection is an audit event, not a record mutation: the record model has
        // no "used" counter and nothing is written to records.json here.
        audit({
          event: 'inject',
          sessionId: sessionOf(payload)?.id,
          ids: rendered.ids,
          chars: rendered.text.length,
          snapshot,
        })
      }
      if (projectKeyChanged) void persist()
    } catch (error) {
      logger?.warn?.(`dsh-memnote: index injection failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  const failures = new Map()
  const pushed = new Map()

  const bucketOf = (map, sessionId) => {
    let bucket = map.get(sessionId)
    if (bucket === undefined) {
      bucket = new Map()
      if (map.size > MAX_TRACKED_SESSIONS) map.clear()
      map.set(sessionId, bucket)
    }
    return bucket
  }

  const observedResolution = (record) => {
    const failed = record.failedCall
    const success = record.successCall
    if (typeof failed !== 'string' || typeof success !== 'string' || failed === success) return undefined
    const short = (value) => (value.length > 120 ? `${value.slice(0, 119)}…` : value)
    return `失败：${short(failed)} → 成功：${short(success)}`
  }

  const rememberFailure = (exec, result, text) => {
    const clean = stripTip(text)
    if (clean.trim().length === 0) return
    // An approval denial or a user-cancelled call is a decision, not a pitfall.
    if (isUserDecision(clean)) return
    const sessionId = sessionOf(exec)?.id ?? 'unknown'
    const bucket = bucketOf(failures, sessionId)
    const signals = extractSignals(clean)
    const classKey = classFingerprintOf(exec.name, clean)
    bucket.set(exec.name, {
      classKey,
      text: clean,
      argsDigest: digestArgs(exec.arguments),
      at: Date.now(),
    })
    if (!cfg.autoCapture) return

    const existing = store.byFingerprint(classKey)
    if (existing !== undefined) {
      if (existing.status === 'deprecated') return
      existing.recurrence = (existing.recurrence ?? 1) + 1
      existing.updatedAt = Date.now()
      if (existing.failedCall === undefined) existing.failedCall = commandSummaryOf(exec.arguments)
      if (existing.route === undefined) existing.route = routeOf(exec)
      store.enforceCaps()
      void persist()
      audit({ event: 'capture-failure', id: existing.id, tool: exec.name, fingerprint: classKey })
      return
    }

    if (clean.length < 6 || looksSecret(clean)) return
    const record = store.add({
      kind: 'lesson',
      scope: 'project',
      projectKey: projectKeyFor(exec),
      title: cleanTitle(exec.name, clean),
      oneLiner: `${exec.name} 失败`,
      body: `症状：${clean.replace(/\s+/g, ' ').trim().slice(0, cfg.maxBodyChars - 40)}\n解法：（待补：成功调用或 AI 复盘）`,
      signals,
      fingerprint: classKey,
      failedCall: commandSummaryOf(exec.arguments),
      route: routeOf(exec),
      status: 'draft',
      confidence: 0.55,
      evidence: {
        sessionId,
        tool: exec.name,
        quote: clean.slice(0, 200),
        exactFingerprint: fingerprintOf(exec.name, signals, clean),
      },
    })
    store.enforceCaps()
    void persist()
    audit({ event: 'capture-failure', id: record.id, tool: exec.name, fingerprint: classKey })
  }

  const recordSuccess = (exec) => {
    if (!cfg.autoCapture) return
    const sessionId = sessionOf(exec)?.id ?? 'unknown'
    const bucket = failures.get(sessionId)
    if (bucket === undefined) return
    const previous = bucket.get(exec.name)
    if (previous === undefined) return
    if (previous.argsDigest === digestArgs(exec.arguments)) return
    bucket.delete(exec.name)

    const existing = store.byFingerprint(previous.classKey)
    if (existing === undefined || existing.status === 'deprecated') return
    const successCall = commandSummaryOf(exec.arguments)
    if (successCall !== undefined) existing.successCall = successCall
    if (existing.resolutionSource !== 'ai') {
      const observed = observedResolution(existing)
      if (observed !== undefined) {
        existing.resolution = observed
        existing.resolutionSource = 'observed'
        existing.oneLiner = observed.slice(0, 100)
        existing.body = `症状：${previous.text.replace(/\s+/g, ' ').trim().slice(0, Math.max(80, cfg.maxBodyChars - 60))}\n解法：${observed}`
      }
    }
    existing.updatedAt = Date.now()
    if (existing.status === 'draft'
      && existing.recurrence >= cfg.ai.minRecurrence
      && typeof existing.resolution === 'string') {
      existing.status = 'confirmed'
      existing.confidence = Math.max(existing.confidence ?? 0.6, 0.75)
    }
    store.enforceCaps()
    void persist()
    audit({ event: 'capture-success', id: existing.id, tool: exec.name, fingerprint: existing.fingerprint })
    if (existing.resolutionSource !== 'ai' && existing.recurrence >= cfg.ai.minRecurrence) {
      enqueueAi(existing, existing.route ?? routeOf(exec), sessionId)
    }
  }

  ctx.on('tools/result', (exec, result) => {
    try {
      if (exec === undefined || exec?.agent === undefined) return
      if (typeof exec.name === 'string' && exec.name.startsWith('dshmem_')) return
      const text = textOf(result)
      if (isFailure(result, text)) {
        rememberFailure(exec, result, text)
        return
      }
      recordSuccess(exec)
    } catch (error) {
      logger?.warn?.(`dsh-memnote: capture failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (!cfg.pushOnFailure || decision?.kind !== 'accept') return decision
      if (exec?.agent === undefined || String(exec.name ?? '').startsWith('dshmem_')) return decision
      const text = stripTip(textOf(result))
      if (!isFailure(result, text)) return decision
      if ('value' in decision) return decision
      const fingerprint = classFingerprintOf(exec.name, text)
      const sessionId = sessionOf(exec)?.id ?? 'unknown'
      const already = bucketOf(pushed, sessionId)
      if (already.has(fingerprint)) return decision
      const record = store.all().find((item) => item.fingerprint === fingerprint && item.status === 'confirmed')
      if (record === undefined) return decision
      already.set(fingerprint, Date.now())
      audit({ event: 'push', id: record.id, tool: exec.name, sessionId })
      const base = Array.isArray(decision.content) ? decision.content : (Array.isArray(result?.content) ? result.content : [])
      return { ...decision, content: [...base, { type: 'text', text: renderTip(record) }] }
    } catch (error) {
      logger?.warn?.(`dsh-memnote: push failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  const DECISION_PATTERN = /(以后都|今后|一律|下次都|统一用|别再用|不要再用|记住[:：]|记一下)/
  const seenDecisions = new Set()

  /** Extract plain text from a `user/message` payload, tolerating both shapes. */
  const userText = (data) => {
    if (typeof data === 'string') return data
    const content = data?.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
        .map((block) => String(block.text ?? ''))
        .join('\n')
    }
    return ''
  }

  // Automatic decision capture (design §3.3 trigger 3). The payload shape of
  // `session/event` is not part of the documented surface here, so the listener
  // accepts both plausible shapes and no-ops when it cannot recognize one.
  ctx.on('session/event', (first, second) => {
    try {
      if (!cfg.autoCapture) return
      const event = typeof first?.type === 'string' ? first : second
      const session = typeof first?.type === 'string' ? (second ?? event?.session) : (first?.id !== undefined ? first : event?.session)
      if (event?.type !== 'user/message') return
      const text = userText(event.data).trim()
      // Agent-to-agent traffic also arrives as a user-role message; it is not a
      // user instruction and must never become a "decision".
      if (/^Agent\s+\S+\s+sent a message[:：]/i.test(text)) return
      if (/^\[?(?:assistant|agent)\]/i.test(text)) return
      if (text.length < 8 || text.length > 400) return
      if (!DECISION_PATTERN.test(text) || looksSecret(text)) return
      const key = createHash('sha1').update(text).digest('hex').slice(0, 16)
      if (seenDecisions.has(key)) return
      seenDecisions.add(key)
      if (seenDecisions.size > 500) seenDecisions.clear()
      const record = store.add({
        kind: 'decision',
        scope: 'project',
        projectKey: projectKeyFor({ agent: { session } }),
        title: text.replace(/\s+/g, ' ').slice(0, 60),
        oneLiner: '用户口述的规则，待确认',
        body: `用户原话：${text.slice(0, 300)}`,
        status: 'draft',
        confidence: 0.5,
        evidence: { sessionId: session?.id, quote: text.slice(0, 200) },
      })
      store.enforceCaps()
      void persist()
      audit({ event: 'capture-decision', id: record.id, sessionId: session?.id })
    } catch (error) {
      logger?.warn?.(`dsh-memnote: decision capture failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.effect(() => () => {
    disposed = true
    void persist()
  }, 'dshmem.flush')

  logger?.info?.(`dsh-memnote: ready at ${cfg.storeDir} (${store.stats().confirmed} confirmed, ${store.stats().draft} draft)`)
}

export { shortId }