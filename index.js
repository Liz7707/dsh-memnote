/**
 * dsh-memnote: cross-session memory for DeepSeek Harness.
 *
 * Three pieces, one row:
 *  - a per-agent index section frozen when the agent is created, so the prompt
 *    prefix stays byte-stable for the whole session (KV-cache friendly);
 *  - zero-LLM capture: tool failures become draft lessons, a later success of
 *    the same tool with different arguments records a resolution, and the
 *    second occurrence confirms it;
 *  - failure-time push: a confirmed lesson is appended to the failing tool
 *    result, so the model sees the fix in the same step.
 *
 * @module dsh-memnote
 */

import { appendFile, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { runGc } from './lib/control.js'
import { digestArgs, extractSignals, fingerprintOf, isFailure, looksSecret, stripTip, textOf, titleFrom } from './lib/extract.js'
import { shouldAutoRun } from './lib/gc.js'
import { readAudit } from './lib/metrics.js'
import { renderIndex, renderTip, shortId } from './lib/render.js'
import { createPanelHandler, writeReport } from './lib/server.js'
import { defaultStoreDir, projectKeyOfSync, Store } from './lib/store.js'
import { makeTools } from './lib/tools.js'

export const name = 'memnote'

export const inject = ['tools', 'systemPrompt', 'webServer', 'connection']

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
  gcAuto: Schema.boolean().default(true).description('Run GC automatically once the design thresholds are met (weekly, >=5 sessions, pressure or size).'),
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

  const toolConfig = {
    get maxBodyChars() { return cfg.maxBodyChars },
    projectKeyFor,
    indexCharsFor: (source) => indexFor(source).text.length,
    enforceCaps: (target) => target.enforceCaps(),
    audit,
    auditFile,
    reportPath: path.join(cfg.storeDir, 'report.html'),
    get budgetChars() { return cfg.maxIndexChars + cfg.maxUserChars },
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
        const decision = shouldAutoRun({
          records: store.all(),
          events,
          lastGc: store.state.meta?.lastGc ?? 0,
          budgetChars: cfg.maxIndexChars + cfg.maxUserChars,
          latestChars,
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
      store.state.meta = { ...(store.state.meta ?? {}), lastProjectKey: projectKeyFor(payload) }
      agent.ctx.systemPrompt.section({
        name: 'dshmem:index',
        order: 4000,
        text: rendered.text,
        interpolate: false,
      })
      const snapshot = await writeSnapshot(sessionOf(payload)?.id, agent.id, rendered.text)
      if (rendered.ids.length > 0) {
        for (const id of rendered.ids) store.touch(id)
        void persist()
        audit({
          event: 'inject',
          sessionId: sessionOf(payload)?.id,
          ids: rendered.ids,
          chars: rendered.text.length,
          snapshot,
        })
      }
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

  const rememberFailure = (exec, result, text) => {
    const clean = stripTip(text)
    if (clean.trim().length === 0) return
    const sessionId = sessionOf(exec)?.id ?? 'unknown'
    const bucket = bucketOf(failures, sessionId)
    const signals = extractSignals(clean)
    const fingerprint = fingerprintOf(exec.name, signals, clean)
    bucket.set(exec.name, {
      fingerprint,
      signals,
      text: clean,
      argsDigest: digestArgs(exec.arguments),
      at: Date.now(),
    })
    if (!cfg.autoCapture) return

    const existing = store.byFingerprint(fingerprint)
    if (existing !== undefined) {
      existing.recurrence = (existing.recurrence ?? 1) + 1
      existing.updatedAt = Date.now()
      if (existing.status === 'draft' && existing.recurrence >= 2 && typeof existing.resolution === 'string') {
        existing.status = 'confirmed'
        existing.confidence = 0.75
      }
      store.enforceCaps()
      void persist()
      return
    }

    const title = titleFrom(clean)
    if (title.length < 6 || looksSecret(clean)) return
    const record = store.add({
      kind: 'lesson',
      scope: 'project',
      projectKey: projectKeyFor(exec),
      title,
      oneLiner: `${exec.name} 失败`,
      body: `症状：${clean.replace(/\s+/g, ' ').trim().slice(0, cfg.maxBodyChars - 40)}\n解法：（待补：下一次成功或人工确认）`,
      signals,
      fingerprint,
      status: 'draft',
      confidence: 0.55,
      evidence: { sessionId, tool: exec.name, quote: clean.slice(0, 200) },
    })
    store.enforceCaps()
    void persist()
    audit({ event: 'capture-failure', id: record.id, tool: exec.name, fingerprint })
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

    const existing = store.byFingerprint(previous.fingerprint)
    if (existing === undefined) return
    const resolution = '改用不同输入后成功（同一工具，参数已变化）'
    existing.resolution = resolution
    existing.verify = '同一工具换参数后成功'
    existing.body = `症状：${previous.text.replace(/\s+/g, ' ').trim().slice(0, Math.max(80, cfg.maxBodyChars - 60))}\n解法：${resolution}`
    existing.recurrence = (existing.recurrence ?? 1) + 1
    existing.updatedAt = Date.now()
    if (existing.status === 'draft' && existing.recurrence >= 2) {
      existing.status = 'confirmed'
      existing.confidence = 0.75
    }
    store.enforceCaps()
    void persist()
    audit({ event: 'capture-success', id: existing.id, tool: exec.name })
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
      const signals = extractSignals(text)
      const fingerprint = fingerprintOf(exec.name, signals, text)
      const sessionId = sessionOf(exec)?.id ?? 'unknown'
      const already = bucketOf(pushed, sessionId)
      if (already.has(fingerprint)) return decision
      const record = store.all().find((item) => item.fingerprint === fingerprint && item.status === 'confirmed')
      if (record === undefined) return decision
      already.set(fingerprint, Date.now())
      store.touch(record.id)
      void persist()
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
      if (text.length < 8 || text.length > 400) return
      if (!DECISION_PATTERN.test(text) || looksSecret(text)) return
      const key = `${session?.id ?? ''}:${text.slice(0, 80)}`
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
    void persist()
  }, 'dshmem.flush')

  logger?.info?.(`dsh-memnote: ready at ${cfg.storeDir} (${store.stats().confirmed} confirmed, ${store.stats().draft} draft)`)
}

export { shortId }