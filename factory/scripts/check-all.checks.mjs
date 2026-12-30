import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkBannedPhrases, discoverCheckFiles, discoverPluginDirs, runPluginChecks } from './check-all.mjs'
import { findStaleRunningTasks } from './factory-metrics.mjs'

test('findStaleRunningTasks flags stale running tasks and ignores settled ones', () => {
  const now = Date.parse('2026-12-26T10:00:00.000Z')
  const stale = findStaleRunningTasks({
    tasks: [
      { dispatchId: 'd1', role: 'reviewer', agent: 'claude', outcome: 'running', startedAt: '2026-12-26T08:30:00.000Z' },
      { dispatchId: 'd2', role: 'builder', agent: 'dsh', outcome: 'running', startedAt: '2026-12-26T09:40:00.000Z' },
      { dispatchId: 'd3', role: 'reviewer', agent: 'claude', outcome: 'succeeded', startedAt: '2026-12-25T08:00:00.000Z' },
      { dispatchId: 'd4', role: 'builder', agent: 'codex', outcome: 'running' }
    ]
  }, { maxBusyMinutes: 60, now })
  assert.equal(stale.length, 2)
  assert.equal(stale[0].dispatchId, 'd1')
  assert.equal(stale[0].ageMinutes, 90)
  assert.equal(stale[1].dispatchId, 'd4')
  assert.equal(stale[1].reason, 'invalid_startedAt')
})

test('checkBannedPhrases detects stale rule wording in steering files', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-all-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const cleanFile = path.join(tmp, 'clean.md')
  const dirtyFile = path.join(tmp, 'dirty.md')
  fs.writeFileSync(cleanFile, '静默自主决策，写审必分。', 'utf8')
  fs.writeFileSync(dirtyFile, '请遵守先议后派硬门禁。', 'utf8')

  const hits = checkBannedPhrases([cleanFile, dirtyFile])
  assert.equal(hits.length, 1)
  assert.equal(hits[0].file, dirtyFile)
  assert.equal(hits[0].phrase, '先议后派')
})

test('discoverCheckFiles and discoverPluginDirs work cleanly with zero plugins', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-all-plugins-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const scriptsDir = path.join(tmp, 'scripts')
  const hooksDir = path.join(tmp, 'hooks')
  const pluginsDir = path.join(tmp, 'plugins')
  fs.mkdirSync(scriptsDir, { recursive: true })
  fs.mkdirSync(hooksDir, { recursive: true })
  fs.mkdirSync(pluginsDir, { recursive: true })
  fs.writeFileSync(path.join(scriptsDir, 'a.checks.mjs'), '')
  fs.writeFileSync(path.join(hooksDir, 'h.checks.mjs'), '')

  const found = discoverCheckFiles(scriptsDir, pluginsDir, hooksDir)
  assert.equal(found.scriptChecks.length, 1)
  assert.equal(found.pluginChecks.length, 0)
  assert.equal(found.hookChecks.length, 1)
  assert.equal(found.all.length, 2)
  assert.deepEqual(discoverPluginDirs(pluginsDir), [])
  assert.equal(runPluginChecks([]).ok, true)
})

test('check-all CLI lists available options on unknown flag', () => {
  const script = path.join(import.meta.dirname, 'check-all.mjs')
  let errOut = ''
  try {
    execFileSync(process.execPath, [script, '--bogus'], { encoding: 'utf8', windowsHide: true })
    assert.fail('expected non-zero exit')
  } catch (error) {
    errOut = String(error.stderr || error.stdout || '')
  }
  assert.match(errOut, /Available options:/)
  assert.match(errOut, /--skip-plugin-checks/)
})
