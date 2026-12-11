import assert from 'node:assert/strict'
import test from 'node:test'
import { qualityOf, scoreOf } from '../lib/store.js'

test('legacy usage counters no longer affect the index score', () => {
  const base = { kind: 'lesson', confidence: 0.75, updatedAt: Date.now(), resolution: 'failed A -> succeeded B' }
  const plain = scoreOf(base)
  const legacy = scoreOf({ ...base, usedCount: 99, lastUsedAt: Date.now() })
  assert.ok(Math.abs(plain - legacy) < 1e-6)
})

test('placeholder resolutions rank below a model-reviewed lesson', () => {
  const junk = {
    kind: 'lesson',
    confidence: 0.75,
    updatedAt: Date.now(),
    title: '[stderr] Get-ChildItem: Cannot find path',
    resolution: '改用不同输入后成功（同一工具，参数已变化）',
  }
  const reviewed = {
    kind: 'lesson',
    confidence: 0.8,
    updatedAt: Date.now(),
    title: '拼错脚本名',
    resolutionSource: 'ai',
    resolution: '用 npm run build',
  }
  assert.ok(qualityOf(junk) < 1)
  assert.ok(scoreOf(reviewed) > scoreOf(junk))
})

test('pinned records still win', () => {
  const base = { kind: 'fact', confidence: 0.8, updatedAt: Date.now() }
  assert.ok(scoreOf({ ...base, pinned: true }) > scoreOf(base))
})