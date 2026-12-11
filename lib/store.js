/**
 * Durable record store. One JSON file per profile, atomic replace on every
 * write, all reads served from memory.
 *
 * Invariants (see reports/2026-12-04-DSH记忆系统-自研可行性与设计.md §3.6):
 * - confirmed records are never deleted automatically, only archived;
 * - tombstones keep id + hash + reason, never the body;
 * - project scope is keyed by git root (or realpath of cwd), never a raw cwd string.
 *
 * @module dsh-memnote/store
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** Kind weights used when ranking the index. */
export const KIND_WEIGHTS = {
  preference: 1,
  fact: 0.9,
  decision: 0.88,
  lesson: 0.85,
  reference: 0.8,
}

/** Statuses a record can hold. */
export const STATUSES = ['draft', 'confirmed', 'deprecated', 'archived']

/** $DSH_HOME, or the platform default. */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME?.trim()
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : path.join(homedir(), '.dsh')
}

/** Default directory for this plugin's data. */
export function defaultStoreDir() {
  return path.join(dshHome(), 'dsh-memnote')
}

/**
 * Resolve the isolation key for one working directory: nearest ancestor that
 * contains `.git`, else the real path itself.
 * @param {string} cwd - session working directory.
 * @returns {Promise<string>} normalized absolute key.
 */
export async function projectKeyOf(cwd) {
  let start
  try {
    start = await realpath(cwd)
  } catch {
    start = path.resolve(cwd)
  }
  let current = start
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

/** Synchronous variant of {@link projectKeyOf} for hot paths and tests. */
export function projectKeyOfSync(cwd) {
  let start
  try {
    start = realpathSync(cwd)
  } catch {
    start = path.resolve(String(cwd ?? '.'))
  }
  let current = start
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

/** SHA-1 of a record's body, kept in tombstones for audit without storing text. */
export function hashOf(text) {
  return createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 16)
}

function digest(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}

/** Fields removed from the record model; stripped when an old store loads. */
const LEGACY_FIELDS = ['usedCount', 'lastUsedAt']

function stripLegacy(record) {
  if (record !== null && typeof record === 'object') {
    for (const key of LEGACY_FIELDS) delete record[key]
  }
  return record
}

/**
 * In-memory record set with atomic persistence.
 */
export class Store {
  /**
   * @param {object} options - store options.
   * @param {string} [options.dir] - data directory.
   * @param {number} [options.projectCap] - confirmed records per project.
   * @param {number} [options.userCap] - confirmed user-scope records.
   * @param {number} [options.maxBodyChars] - body length budget.
   */
  constructor({ dir = defaultStoreDir(), projectCap = 300, userCap = 100, maxBodyChars = 400 } = {}) {
    this.dir = dir
    this.file = path.join(dir, 'records.json')
    this.lockFile = `${this.file}.lock`
    this.projectCap = projectCap
    this.userCap = userCap
    this.maxBodyChars = maxBodyChars
    this.state = { version: 1, records: [], tombstones: [], meta: { createdAt: Date.now(), lastGc: 0 } }
    this.loaded = false
    this.saving = Promise.resolve()
    this.loadedHash = ''
    this.lastError = null
  }

  async load() {
    if (this.loaded) return this
    try {
      const raw = await readFile(this.file, 'utf8')
      this.loadedHash = digest(raw)
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.records)) {
        this.state = {
          version: 1,
          records: parsed.records.filter((item) => item !== null && typeof item === 'object').map(stripLegacy),
          tombstones: Array.isArray(parsed.tombstones) ? parsed.tombstones : [],
          meta: parsed.meta !== null && typeof parsed.meta === 'object' ? parsed.meta : { createdAt: Date.now(), lastGc: 0 },
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Corrupt store: start empty rather than taking the Host down.
        this.state = { version: 1, records: [], tombstones: [], meta: { createdAt: Date.now(), lastGc: 0, corruptAt: Date.now() } }
      }
    }
    this.loaded = true
    return this
  }

  /**
   * Persist atomically, under a cross-process lock. When another process wrote
   * the file since our last read, merge that state first instead of losing it.
   * Failures are recorded in `lastError` rather than thrown (the Host must not
   * go down); callers may check it.
   */
  async save() {
    this.saving = this.saving.then(async () => {
      await mkdir(this.dir, { recursive: true })
      const release = await this.acquireLock()
      try {
        let diskRaw = null
        try {
          diskRaw = await readFile(this.file, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (diskRaw !== null) {
          const diskHash = digest(diskRaw)
          if (diskHash !== this.loadedHash) {
            try {
              this.merge(JSON.parse(diskRaw))
            } catch {
              // Disk is corrupt; our in-memory state is the better copy.
            }
          }
        }
        const out = JSON.stringify(this.state)
        const temp = `${this.file}.${process.pid}.tmp`
        await writeFile(temp, out, 'utf8')
        await rename(temp, this.file)
        this.loadedHash = digest(out)
        this.lastError = null
      } finally {
        await release()
      }
    }).catch((error) => {
      this.lastError = error
    })
    return this.saving
  }

  /** Acquire the store lock, healing a stale lock left by a crashed process. */
  async acquireLock() {
    const deadline = Date.now() + 2000
    for (;;) {
      try {
        const handle = await open(this.lockFile, 'wx')
        await handle.writeFile(String(process.pid))
        return async () => {
          await handle.close().catch(() => {})
          await unlink(this.lockFile).catch(() => {})
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const info = await stat(this.lockFile)
          if (Date.now() - info.mtimeMs > 10_000) await unlink(this.lockFile).catch(() => {})
        } catch {
          // The holder released it between our open and stat.
        }
        if (Date.now() > deadline) throw new Error('dsh-memnote: store is locked by another process')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }
  }

  /**
   * Merge a state read from disk into this one.
   * Newer `updatedAt` wins per id; tombstones win over records; unknown ids are
   * adopted. Sealed (dropped) records are not resurrected here.
   * @param {object} disk - parsed state from disk.
   */
  merge(disk) {
    if (disk === null || typeof disk !== 'object') return
    const byId = new Map(this.state.records.map((record) => [record.id, record]))
    for (const record of Array.isArray(disk.records) ? disk.records : []) {
      if (record === null || typeof record !== 'object' || typeof record.id !== 'string') continue
      const mine = byId.get(record.id)
      if (mine === undefined) {
        byId.set(record.id, stripLegacy(record))
      } else if ((record.updatedAt ?? 0) > (mine.updatedAt ?? 0)) {
        byId.set(record.id, stripLegacy(record))
      }
    }
    const tombstones = new Map()
    for (const entry of [...(this.state.tombstones ?? []), ...(disk.tombstones ?? [])]) {
      if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') {
        const known = tombstones.get(entry.id)
        if (known === undefined || (entry.deletedAt ?? 0) > (known.deletedAt ?? 0)) tombstones.set(entry.id, entry)
      }
    }
    for (const [id, entry] of tombstones) {
      const record = byId.get(id)
      if (record !== undefined && (entry.deletedAt ?? 0) >= (record.updatedAt ?? 0)) byId.delete(id)
    }
    this.state.records = [...byId.values()]
    this.state.tombstones = [...tombstones.values()].slice(-500)
    this.state.meta = { ...(disk.meta ?? {}), ...(this.state.meta ?? {}) }
  }

  /** @returns {object[]} all records (live array, do not mutate). */
  all() {
    return this.state.records
  }

  /** @param {string} id - record id. @returns {object | undefined} matching record. */
  byId(id) {
    return this.state.records.find((item) => item.id === id)
  }

  /** @param {string} fingerprint - signal fingerprint. @returns {object | undefined} matching record. */
  byFingerprint(fingerprint) {
    return this.state.records.find((item) => item.fingerprint === fingerprint && item.status !== 'archived')
  }

  /**
   * Insert one record.
   * @param {object} input - record fields.
   * @returns {object} the stored record.
   */
  add(input) {
    const now = Date.now()
    const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : now
    const updatedAt = Number.isFinite(input.updatedAt) ? input.updatedAt : now
    const record = {
      id: randomUUID().replaceAll('-', '').slice(0, 20),
      kind: input.kind ?? 'fact',
      scope: input.scope === 'user' ? 'user' : 'project',
      projectKey: input.scope === 'user' ? undefined : input.projectKey,
      title: String(input.title ?? '').slice(0, 80),
      oneLiner: String(input.oneLiner ?? '').slice(0, 100),
      body: String(input.body ?? '').slice(0, this.maxBodyChars),
      resolution: typeof input.resolution === 'string' ? input.resolution.slice(0, 300) : undefined,
      resolutionSource: typeof input.resolutionSource === 'string' ? input.resolutionSource : undefined,
      failedCall: typeof input.failedCall === 'string' ? input.failedCall : undefined,
      successCall: typeof input.successCall === 'string' ? input.successCall : undefined,
      route: input.route !== null && typeof input.route === 'object' ? input.route : undefined,
      ai: input.ai !== null && typeof input.ai === 'object' ? input.ai : undefined,
      signals: Array.isArray(input.signals) ? input.signals.slice(0, 8) : [],
      fingerprint: input.fingerprint,
      evidence: input.evidence ?? {},
      status: STATUSES.includes(input.status) ? input.status : 'draft',
      confidence: typeof input.confidence === 'number' ? input.confidence : 0.6,
      recurrence: Number.isInteger(input.recurrence) ? input.recurrence : 1,
      pinned: input.pinned === true ? true : undefined,
      supersedes: input.supersedes,
      createdAt,
      updatedAt,
    }
    this.state.records.push(record)
    return record
  }

  /**
   * Patch one record in place.
   * @param {string} id - record id.
   * @param {object} patch - fields to merge.
   * @returns {object | undefined} updated record.
   */
  update(id, patch) {
    const record = this.byId(id)
    if (record === undefined) return undefined
    Object.assign(record, patch, { updatedAt: Date.now() })
    return record
  }

  /**
   * Tombstone a record: body destroyed, audit kept.
   * @param {string} id - record id.
   * @param {string} reason - why it was deleted.
   * @returns {boolean} whether a record was removed.
   */
  tombstone(id, reason = 'user') {
    const index = this.state.records.findIndex((item) => item.id === id)
    if (index < 0) return false
    const record = this.state.records[index]
    this.state.records.splice(index, 1)
    this.state.tombstones.push({
      id: record.id,
      hash: hashOf(record.body),
      kind: record.kind,
      deletedAt: Date.now(),
      reason,
      sessionId: record.evidence?.sessionId,
    })
    if (this.state.tombstones.length > 500) this.state.tombstones.splice(0, this.state.tombstones.length - 500)
    return true
  }

  /**
   * Enforce the candidate-pool caps: the lowest-scoring confirmed record moves
   * to `archived` when a project or the user scope exceeds its cap.
   * @param {object} [weights] - optional ranking override.
   * @returns {string[]} ids archived by this call.
   */
  enforceCaps(weights = {}) {
    const archived = []
    const confirmed = this.state.records.filter((item) => item.status === 'confirmed')
    const groups = new Map()
    for (const record of confirmed) {
      const key = record.scope === 'user' ? 'user' : `project:${record.projectKey ?? 'unknown'}`
      const bucket = groups.get(key) ?? []
      bucket.push(record)
      groups.set(key, bucket)
    }
    for (const [key, bucket] of groups) {
      const cap = key === 'user' ? this.userCap : this.projectCap
      if (bucket.length <= cap) continue
      const ranked = bucket.slice().sort((left, right) => scoreOf(left, weights) - scoreOf(right, weights))
      for (const record of ranked.slice(0, bucket.length - cap)) {
        record.status = 'archived'
        record.updatedAt = Date.now()
        archived.push(record.id)
      }
    }
    return archived
  }

  /**
   * Remove records without a tombstone. Only for content already preserved
   * elsewhere (annual sealing); everything else goes through `tombstone`.
   * @param {string[]} ids - record ids to drop.
   * @returns {number} how many were removed.
   */
  dropMany(ids) {
    const wanted = new Set(ids)
    const before = this.state.records.length
    this.state.records = this.state.records.filter((record) => !wanted.has(record.id))
    return before - this.state.records.length
  }

  /** @returns {object} counters for stats. */
  stats() {
    const counts = { draft: 0, confirmed: 0, deprecated: 0, archived: 0 }
    for (const record of this.state.records) counts[record.status] = (counts[record.status] ?? 0) + 1
    return {
      total: this.state.records.length,
      ...counts,
      tombstones: this.state.tombstones.length,
      lastGc: this.state.meta?.lastGc ?? 0,
      file: this.file,
    }
  }
}

const DAY = 86_400_000

/**
 * Ranking quality factor for the index. Injection is not evidence of value:
 * a record that was merely injected under the old policy must not outrank a
 * hand-written or model-reviewed one. Placeholder resolutions are demoted
 * below fresh, specific memory.
 * @param {object} record - record to score.
 * @returns {number} multiplier around 1.
 */
export function qualityOf(record) {
  if (record?.pinned === true) return 1
  if (record?.resolutionSource === 'ai') return 1.15
  if (record?.resolutionSource === 'manual') return 1.1
  const resolution = String(record?.resolution ?? '')
  if (resolution.includes('改用不同输入后成功')) return 0.35
  if (record?.kind === 'lesson' && /^\[stderr\]|^STDERR|^Traceback|^\[object Object\]/i.test(String(record?.title ?? ''))) return 0.6
  return 1
}

/**
 * Ranking score for the index: pinned first, then kind, confidence, freshness,
 * and quality. Prior use is deliberately not a factor: the old +15% "used"
 * boost let repeatedly injected noise promote itself forever.
 * @param {object} record - record to score.
 * @param {object} [weights] - kind weight override.
 * @returns {number} score.
 */
export function scoreOf(record, weights = KIND_WEIGHTS) {
  const kind = weights[record.kind] ?? 0.8
  const ageDays = Math.max(0, (Date.now() - (record.updatedAt ?? record.createdAt ?? Date.now())) / DAY)
  const freshness = Math.exp(-ageDays / 45)
  const pinned = record.pinned === true ? 1.6 : 1
  return pinned * kind * (record.confidence ?? 0.6) * freshness * qualityOf(record)
}