import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_BYTES,
  DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_LINES,
  DEFAULT_AUTO_HANDOFF_BYTES,
  METRIC_VERSION,
  evaluateAutoHandoff,
  resolveWarnBytes,
  resolveWarnLines
} from './auto-handoff-guard.mjs'

test('Antigravity PreInvocation measures transcript_full.jsonl, ignores large -wal, and triggers at 1x/2x', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-handoff-ag-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const convId = 'conv-123'
  const artifactDir = path.join(root, 'brain', convId)
  const logsDir = path.join(artifactDir, '.system_generated', 'logs')
  const convDir = path.join(root, 'conversations')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.mkdirSync(convDir, { recursive: true })
  const fullLog = path.join(logsDir, 'transcript_full.jsonl')
  const dbPath = path.join(convDir, `${convId}.db`)
  const walPath = `${dbPath}-wal`

  const payload = {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    artifactDirectoryPath: artifactDir,
    invocationNum: 3
  }

  fs.writeFileSync(dbPath, Buffer.alloc(400))
  fs.writeFileSync(walPath, Buffer.alloc(20 * 1024 * 1024))
  fs.writeFileSync(fullLog, Buffer.alloc(500))
  assert.equal(evaluateAutoHandoff(payload, { env: {}, warnBytes: 1000 }).triggered, false)

  fs.writeFileSync(fullLog, Buffer.alloc(1100))
  const first = evaluateAutoHandoff(payload, { env: {}, warnBytes: 1000 })
  assert.equal(first.triggered, true)
  assert.equal(first.level, 1)
  const parsed = JSON.parse(first.output)
  assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /\[auto-handoff 触发\]/)
  assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /handoff\.mjs --create --launch --auto/)

  const dup = evaluateAutoHandoff(payload, { env: {}, warnBytes: 1000 })
  assert.equal(dup.triggered, false)
  assert.equal(dup.output, '{}')

  fs.writeFileSync(fullLog, Buffer.alloc(2200))
  const second = evaluateAutoHandoff(payload, { env: {}, warnBytes: 1000 })
  assert.equal(second.triggered, true)
  assert.equal(second.level, 2)
  assert.match(second.message, /硬上限/)

  assert.equal(resolveWarnBytes({}, 'antigravity'), DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_BYTES)
  assert.equal(resolveWarnBytes({}, 'antigravity'), 1536 * 1024)
  assert.equal(resolveWarnLines({}, 'antigravity'), DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_LINES)
  assert.equal(resolveWarnLines({}, 'antigravity'), 500)
  assert.equal(resolveWarnBytes({}, 'claude'), DEFAULT_AUTO_HANDOFF_BYTES)
  assert.equal(resolveWarnLines({}, 'claude'), 0)
  assert.equal(resolveWarnBytes({}, 'codex'), DEFAULT_AUTO_HANDOFF_BYTES)
})

test('Antigravity triggers on line count and resets legacy state missing metricVersion', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-handoff-lines-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const convId = 'conv-lines'
  const artifactDir = path.join(root, 'brain', convId)
  const logsDir = path.join(artifactDir, '.system_generated', 'logs')
  const scratchDir = path.join(artifactDir, 'scratch')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.mkdirSync(scratchDir, { recursive: true })
  const fullLog = path.join(logsDir, 'transcript_full.jsonl')
  const stateFile = path.join(scratchDir, '.auto-handoff-guard.json')

  // Simulate legacy state locked at level 2 without metricVersion (pre-WAL fix)
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ [`antigravity:${convId}`]: { lastLevel: 2, bytes: 17000000 } }),
    'utf8'
  )

  const payload = {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    artifactDirectoryPath: artifactDir,
    invocationNum: 10
  }

  fs.writeFileSync(fullLog, Array.from({ length: 210 }, () => '{}').join('\n') + '\n', 'utf8')
  const first = evaluateAutoHandoff(payload, { env: {}, warnBytes: 10 * 1024 * 1024, warnLines: 200 })
  assert.equal(first.triggered, true)
  assert.equal(first.level, 1)
  assert.equal(first.lines, 210)
  assert.match(first.message, /210 行/)

  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(persisted[`antigravity:${convId}`].metricVersion, METRIC_VERSION)

  fs.writeFileSync(fullLog, Array.from({ length: 405 }, () => '{}').join('\n') + '\n', 'utf8')
  const second = evaluateAutoHandoff(payload, { env: {}, warnBytes: 10 * 1024 * 1024, warnLines: 200 })
  assert.equal(second.triggered, true)
  assert.equal(second.level, 2)
  assert.match(second.message, /硬上限/)
})

test('Claude and Codex UserPromptSubmit payloads emit hookSpecificOutput and skip worker sessions', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-handoff-cc-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateFile = path.join(root, 'state.json')
  const transcript = path.join(root, '.codex', 'sessions', 's1.jsonl')
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  fs.writeFileSync(transcript, Buffer.alloc(2048))

  const payload = {
    hook_event_name: 'UserPromptSubmit',
    session_id: 's1',
    transcript_path: transcript
  }

  const skippedWorker = evaluateAutoHandoff(payload, {
    env: { ORCA_TERMINAL_HANDLE: 'structworker_abc' },
    warnBytes: 1024,
    stateFile
  })
  assert.equal(skippedWorker.triggered, false)

  const res = evaluateAutoHandoff(payload, { env: {}, warnBytes: 1024, stateFile })
  assert.equal(res.triggered, true)
  assert.equal(res.client, 'codex')
  const out = JSON.parse(res.output)
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(out.hookSpecificOutput.additionalContext, /\[auto-handoff 触发\]/)
})

test('CLI fails open with {} and exit 0 on malformed stdin', () => {
  const script = path.join(import.meta.dirname, 'auto-handoff-guard.mjs')
  const out = execFileSync(process.execPath, [script], {
    input: 'not-json',
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(out.trim(), '{}')
})

test('evaluateAutoHandoff skips full line scan once hard limit is emitted or byte hard limit already triggers', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-handoff-fast-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const convId = 'conv-fast'
  const artifactDir = path.join(root, 'brain', convId)
  const logsDir = path.join(artifactDir, '.system_generated', 'logs')
  fs.mkdirSync(logsDir, { recursive: true })
  const fullLog = path.join(logsDir, 'transcript_full.jsonl')
  fs.writeFileSync(fullLog, Buffer.alloc(3000))

  const payload = {
    hookEventName: 'PreInvocation',
    conversationId: convId,
    artifactDirectoryPath: artifactDir
  }

  let scans = 0
  const counter = () => {
    scans += 1
    return 999
  }
  const hitHard = evaluateAutoHandoff(payload, { env: {}, warnBytes: 1000, warnLines: 500, lineCounter: counter })
  assert.equal(hitHard.triggered, true)
  assert.equal(hitHard.level, 2)
  assert.equal(scans, 0)

  const afterHard = evaluateAutoHandoff(payload, { env: {}, warnBytes: 1000, warnLines: 500, lineCounter: counter })
  assert.equal(afterHard.triggered, false)
  assert.equal(scans, 0)
})
