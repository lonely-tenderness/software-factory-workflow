import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WINDOWS_ORCA_BIN, isoWeekId, readTailUtf8, resolveOrcaBin } from './io.mjs'

test('readTailUtf8 preserves a complete first line when tail offset lands exactly on a newline boundary', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'io-tail-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'sample.jsonl')
  const line1 = '{"id":1}\n'
  const line2 = '{"id":2}\n'
  const line3 = '{"id":3}\n'
  fs.writeFileSync(file, line1 + line2 + line3, 'utf8')

  // Exact boundary right after line1: must preserve line2 and line3.
  const exact = readTailUtf8(file, Buffer.byteLength(line2 + line3, 'utf8'))
  assert.equal(exact, line2 + line3)

  // Mid-line boundary inside line2: must drop partial line2 and preserve line3.
  const mid = readTailUtf8(file, Buffer.byteLength(line3, 'utf8') + 3)
  assert.equal(mid, line3)
})

test('resolveOrcaBin and isoWeekId provide shared runtime defaults', () => {
  assert.equal(resolveOrcaBin({ ORCA_CLI_COMMAND: '/custom/orca' }, 'win32'), '/custom/orca')
  assert.equal(resolveOrcaBin({}, 'win32'), WINDOWS_ORCA_BIN)
  assert.equal(resolveOrcaBin({}, 'linux'), 'orca')
  assert.equal(isoWeekId(new Date('2026-12-28T00:00:00.000Z')), '2026-W53')
  // Local calendar date mode preserves local Monday boundary even when UTC is still Sunday.
  assert.equal(isoWeekId(new Date(2026, 11, 28, 0, 30, 0), { local: true }), '2026-W53')
})
