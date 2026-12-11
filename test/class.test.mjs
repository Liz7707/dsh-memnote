import assert from 'node:assert/strict'
import test from 'node:test'
import { classFingerprintOf, cleanTitle, commandSummaryOf } from '../lib/extract.js'

test('class fingerprint is stable across paths, line numbers, and temp names', () => {
  const a = classFingerprintOf('pwsh', "Get-ChildItem: Cannot find path 'C:\\work\\a' because it does not exist. [exit code: 1]")
  const b = classFingerprintOf('pwsh', "Get-ChildItem: Cannot find path 'D:\\other\\b' because it does not exist. [exit code: 1]")
  assert.equal(a, b)
  const c = classFingerprintOf('pwsh', 'Warning: Detected unsettled top-level await at file:///C:/Temp/dshchk-a1/harness.mjs:10')
  const d = classFingerprintOf('pwsh', 'Warning: Detected unsettled top-level await at file:///C:/Temp/dshchk-b2/harness.mjs:12')
  assert.equal(c, d)
})

test('class fingerprint separates different error classes and tools', () => {
  const missing = classFingerprintOf('pwsh', "Cannot find path 'C:\\a'")
  const denied = classFingerprintOf('pwsh', 'Access is denied. [exit code: 5]')
  const other = classFingerprintOf('read', "Cannot find path 'C:\\a'")
  assert.notEqual(missing, denied)
  assert.notEqual(missing, other)
})

test('commandSummaryOf prefers the command and file path, and drops secrets', () => {
  assert.equal(commandSummaryOf({ command: 'npm run build', timeout: 1000 }), 'npm run build')
  assert.equal(commandSummaryOf({ file_path: 'C:\\work\\a.txt', old_string: 'x' }), 'C:\\work\\a.txt')
  assert.equal(commandSummaryOf({ token: 'sk-abcdefghijklmnopqrstuvwx' }), undefined)
  assert.equal(commandSummaryOf(undefined), undefined)
})

test('cleanTitle strips stream prefixes and reduces a traceback to its exception', () => {
  const title = cleanTitle('pwsh', 'STDERR: [stderr] Warning: Detected unsettled top-level await [exit code: 13]')
  assert.ok(title.startsWith('[pwsh] '))
  assert.ok(!title.includes('[stderr]'))
  assert.ok(!title.includes('[exit code'))
  const python = cleanTitle('pwsh', 'Traceback (most recent call last):\n  File "x.py", line 1\nValueError: bad value')
  assert.ok(python.includes('ValueError: bad value'))
})