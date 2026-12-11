import assert from 'node:assert/strict'
import test from 'node:test'
import {
  digestArgs,
  extractSignals,
  fingerprintOf,
  isFailure,
  isUserDecision,
  looksSecret,
  normalizeError,
  stripTip,
  textOf,
  titleFrom,
} from '../lib/extract.js'

test('textOf joins only text blocks', () => {
  const result = { content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }
  assert.equal(textOf(result), 'a\nb')
  assert.equal(textOf(undefined), '')
})

test('isFailure sees error flag, exit code, and sandbox denial', () => {
  assert.equal(isFailure({ isError: true, content: [] }), true)
  assert.equal(isFailure({ content: [{ type: 'text', text: 'boom\n[exit code: 1]' }] }), true)
  assert.equal(isFailure({ content: [{ type: 'text', text: '[sandbox: file access denied under mode]' }] }), true)
  assert.equal(isFailure({ content: [{ type: 'text', text: 'all good' }] }), false)
})

test('isFailure ignores an exit-code marker quoted inside successful output', () => {
  const listing = 'title\nlesson  old [exit code: 1]\nstatus: confirmed'
  assert.equal(isFailure({ content: [{ type: 'text', text: listing }] }), false)
})

test('user decisions are not lessons to capture', () => {
  assert.equal(isUserDecision('Error: the user rejected tool "plugin_manager"'), true)
  assert.equal(isUserDecision('tool call aborted'), true)
  assert.equal(isUserDecision('npm ERR! missing script: buid'), false)
})

test('normalizeError strips paths, line numbers, and hex addresses', () => {
  const raw = 'ENOENT: no such file, open D:\\work\\a\\b.txt:12:3 at 0x7ffabc1234'
  const out = normalizeError(raw)
  assert.ok(!out.includes('D:\\work'))
  assert.ok(!out.includes(':12:3'))
  assert.ok(!out.includes('0x7ffabc1234'))
  assert.ok(out.includes('ENOENT'))
})

test('extractSignals keeps error codes and exit codes', () => {
  const signals = extractSignals('Error: ENOENT while reading [exit code: 2] in sandbox: file access denied')
  assert.ok(signals.includes('ENOENT'))
  assert.ok(signals.some((item) => item.toLowerCase().includes('exit code')))
  assert.ok(signals.some((item) => item.toLowerCase().includes('sandbox')))
})

test('fingerprint ignores signal order but not tool name', () => {
  const a = fingerprintOf('pwsh', ['ENOENT', 'exit code 1'])
  const b = fingerprintOf('pwsh', ['exit code 1', 'ENOENT'])
  const c = fingerprintOf('read', ['ENOENT', 'exit code 1'])
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test('digestArgs is key-order insensitive', () => {
  assert.equal(digestArgs({ a: 1, b: 2 }), digestArgs({ b: 2, a: 1 }))
  assert.notEqual(digestArgs({ a: 1 }), digestArgs({ a: 2 }))
})

test('looksSecret catches common credentials', () => {
  assert.equal(looksSecret('token sk-abcdefghijklmnopqrstuvwx'), true)
  assert.equal(looksSecret('-----BEGIN OPENSSH PRIVATE KEY-----'), true)
  assert.equal(looksSecret('normal project note'), false)
})

test('titleFrom produces a short one-liner', () => {
  const title = titleFrom('Error: ENOENT: no such file or directory, open D:\\very\\long\\path\\to\\file.txt')
  assert.ok(title.length <= 48)
  assert.ok(!title.startsWith('Error:'))
})

test('stripTip removes an appended memory tip and keeps the fingerprint stable', () => {
  const plain = 'Error: old_string was not found in "D:\\x\\README.md"'
  const tipped = `${plain}\n\n[记忆命中 #eaa65fde] old_string was not found in "<path>" → 改用不同输入后成功`
  assert.equal(stripTip(tipped), plain)
  assert.equal(stripTip(plain), plain)
  const a = fingerprintOf('edit', extractSignals(plain), plain)
  const b = fingerprintOf('edit', extractSignals(stripTip(tipped)), stripTip(tipped))
  assert.equal(a, b)
})