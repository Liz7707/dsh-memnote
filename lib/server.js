/**
 * HTTP surface for the settings panel.
 *
 * The route is same-origin `fetch` from the Settings page. `webServer` does not
 * authenticate routes, so every request is admitted through `ctx.connection`
 * before anything is read; unknown state fails closed.
 *
 * @module dsh-memnote/server
 */

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { applyPanelAction, panelState, runGc } from './control.js'
import { readLlmEvents } from './cost.js'
import { computeMetrics, readAudit } from './metrics.js'
import { renderReport } from './report.js'

const MAX_BODY = 256 * 1024

function send(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(body.byteLength),
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) {
      const error = new Error('body too large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    const error = new Error('invalid json')
    error.status = 400
    throw error
  }
}

/**
 * Build the request handler.
 * @param {object} options - wiring.
 * @param {object} options.store - loaded Store.
 * @param {object} options.config - live config (mutated by setConfig).
 * @param {() => object} options.indexForPanel - renders the current index.
 * @param {(config: object) => Promise<void>} options.persistConfig - saves overrides.
 * @param {() => Promise<string>} options.report - regenerates the HTML report.
 * @param {(req: object) => boolean} options.isAllowed - admission result.
 * @param {string} options.dir - data directory.
 * @param {string} options.auditFile - audit log path.
 * @param {number} [options.now] - clock override.
 * @returns {(req: object, res: object) => Promise<void>} handler.
 */
function isWriteAllowed(req) {
  const type = String(req.headers?.['content-type'] ?? '').toLowerCase()
  if (!type.startsWith('application/json')) return false
  // A custom header forces a CORS preflight, which a cross-site page cannot pass
  // without our cooperation. This is the real CSRF defense; the Origin value is
  // logged for diagnosis instead of enforced (desktop shells and proxies rewrite it).
  return String(req.headers?.['x-dshmem'] ?? '') === 'panel'
}

export function createPanelHandler({ store, config, indexForPanel, persistConfig, report, isAllowed, dir, auditFile, policy = () => 'standard', caps = () => ({ projectCap: 300, userCap: 100 }), onReject = () => {}, now = Date.now }) {
  const stateNow = async (query = {}) => {
    const events = await readAudit(auditFile)
    const metrics = computeMetrics({
      records: store.all(),
      events,
      budgetChars: config.maxIndexChars + config.maxUserChars,
      now: now(),
      llmEvents: await readLlmEvents(dir),
      price: config.ai?.price,
    })
    return panelState({ store, config, index: indexForPanel(), metrics, now: now(), query })
  }

  return async function handle(req, res) {
    try {
      if (!isAllowed(req)) {
        onReject({ reason: 'admit', method: String(req.method ?? ''), path: String(req.url ?? '') })
        send(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = url.pathname.replace(/\/+$/, '')
      const method = String(req.method ?? 'GET').toUpperCase()

      if (method === 'GET' && route.endsWith('/state')) {
        send(res, 200, {
          ok: true,
          data: await stateNow({
            q: url.searchParams.get('q') ?? '',
            status: url.searchParams.get('status') ?? 'all',
            offset: url.searchParams.get('offset') ?? 0,
            limit: url.searchParams.get('limit') ?? 100,
          }),
        })
        return
      }

      if (method === 'POST') {
        if (!isWriteAllowed(req)) {
          onReject({
            reason: 'csrf',
            method,
            path: route,
            contentType: String(req.headers?.['content-type'] ?? ''),
            marker: String(req.headers?.['x-dshmem'] ?? ''),
            origin: String(req.headers?.origin ?? ''),
            host: String(req.headers?.host ?? ''),
          })
          send(res, 403, { ok: false, error: 'forbidden' })
          return
        }
      }

      if (method === 'POST' && route.endsWith('/action')) {
        const body = await readBody(req)
        const result = await applyPanelAction({ store, config, action: body, now: now() })
        if (!result.ok) {
          send(res, 400, { ok: false, error: result.reason ?? 'action-failed' })
          return
        }
        if (result.changed) {
          await store.save()
          if (String(body.type) === 'setConfig') await persistConfig(config)
        }
        send(res, 200, { ok: true, data: { result, state: await stateNow() } })
        return
      }

      if (method === 'POST' && route.endsWith('/gc/plan')) {
        const reportData = await runGc({ store, dir, dryRun: true, now: now(), policy: policy(), caps: caps() })
        send(res, 200, { ok: true, data: reportData })
        return
      }

      if (method === 'POST' && route.endsWith('/gc/run')) {
        const reportData = await runGc({ store, dir, dryRun: false, now: now(), policy: policy(), caps: caps() })
        send(res, 200, { ok: true, data: { report: reportData, state: await stateNow() } })
        return
      }

      if (method === 'POST' && route.endsWith('/report')) {
        const file = await report()
        send(res, 200, { ok: true, data: { path: file } })
        return
      }

      send(res, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      const status = Number.isFinite(error?.status) ? error.status : 500
      send(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
}

/** Write the dashboard and return its path. */
export async function writeReport({ store, config, dir, now = Date.now() }) {
  const events = await readAudit(path.join(dir, 'audit.jsonl'))
  const metrics = computeMetrics({
    records: store.all(),
    events,
    budgetChars: config.maxIndexChars + config.maxUserChars,
    now,
    llmEvents: await readLlmEvents(dir),
    price: config.ai?.price,
  })
  const html = renderReport({ metrics, records: store.all(), storeFile: store.file })
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'report.html')
  await writeFile(file, html, 'utf8')
  return file
}