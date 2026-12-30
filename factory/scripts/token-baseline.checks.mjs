import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-check-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

import { configPaths } from './config-sync.mjs'
import { collectBaseline, compareBaselines, estimateTokens, readAllowlist } from './token-baseline.mjs'
import { savePoolAtomic } from '../lib/io.mjs'

test('readAllowlist prefers env variable without spawning reg.exe', () => {
  assert.equal(readAllowlist({ ORCA_SKILL_ROOT_ALLOWLIST: ' home-agents,repo ' }), 'home-agents,repo')
})

test('counts a temporary baseline and reports reductions from the original snapshot', t => {
  const home = temp(t)
  const paths = configPaths({ home, sourceRoot: home })
  const skill = path.join(paths.skillRoot, 'example')
  const plugin = path.join(paths.skills.antigravity, '../plugins/sample')
  fs.mkdirSync(skill, { recursive: true })
  fs.mkdirSync(plugin, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: example\ndescription: short desc\n---\n')
  const disabledSkill = path.join(paths.skillRoot, 'disabled-demo')
  fs.mkdirSync(disabledSkill, { recursive: true })
  fs.writeFileSync(path.join(disabledSkill, 'SKILL.md'), '---\nname: disabled-demo\ndescription: hidden\ndisable-model-invocation: true\n---\n')
  fs.writeFileSync(path.join(plugin, 'cache'), '')
  fs.writeFileSync(path.join(home, 'AGENTS.md'), '测试\n')
  savePoolAtomic(paths.mcp.orca, { servers: [{ name: 'pencil' }, { name: 'rea' }] })
  const before = collectBaseline(paths, paths.skillRoot)
  assert.deepEqual(before.rules, { lines: 1, bytes: 7, estimatedTokens: 2 })
  assert.equal(before.skillContextTax.modelInvokedCount, 1)
  assert.equal(before.skillContextTax.userInvokedCount, 1)
  assert.equal(estimateTokens('12345'), 2)
  assert.deepEqual(before.plugins, { topLevel: 1, directories: 1, files: 1 })
  fs.rmSync(plugin, { recursive: true })
  savePoolAtomic(paths.mcp.orca, { servers: [{ name: 'pencil' }] })
  const result = compareBaselines(before, collectBaseline(paths, paths.skills.claude))
  assert.equal(result.delta.orcaMcpReduced, 1)
  assert.equal(result.delta.skillsScanReduced, 2)
  assert.equal(result.delta.cacheFilesRemoved, 1)
})

