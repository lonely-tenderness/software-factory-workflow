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

import {
  applySkillFrontmatterOverlay,
  configPaths,
  coreSkills,
  inspectConfig,
  loadSkillsManifest,
  rollbackConfig,
  summarizeConfigStatus,
  syncConfig,
  validateManifest
} from './config-sync.mjs'
import { readJson, savePoolAtomic } from '../lib/io.mjs'

const TEST_SKILLS = ['plan', 'tdd', 'grilling', 'to-spec']

function fixture(t, skills = TEST_SKILLS) {
  const home = temp(t)
  const paths = configPaths({ home, sourceRoot: path.join(home, 'ai-rules'), managedSkills: skills })
  for (const skill of skills) {
    const directory = path.join(paths.skillRoot, skill)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${skill}\ndescription: test ${skill}\n---\nbody ${skill}\n`)
  }
  for (const name of ['judge-to-article', 'knowledge-column-writer', 'obsidian-markdown', 'reflect',
    'notes-maintainer', 'orchestration']) {
    fs.mkdirSync(path.join(paths.skills.claude, name), { recursive: true })
    fs.writeFileSync(path.join(paths.skills.claude, name, 'SKILL.md'), 'keep')
  }
  savePoolAtomic(paths.manifest, { servers: {
    pencil: { enabled: true, agents: Object.keys(paths.mcp), command: 'pencil', args: ['base'],
      overrides: { claude: { args: ['claude'] }, orca: { id: 'one' } } },
    off: { enabled: false, agents: ['orca'], command: 'disabled' },
    other: { enabled: true, agents: ['claude'], command: 'claude-only' }
  } })
  savePoolAtomic(paths.mcp.claude, { keep: 1, mcpServers: { old: {} } })
  savePoolAtomic(paths.mcp.antigravity, { keep: 2 })
  savePoolAtomic(paths.mcp.orca, { keep: 3 })
  fs.mkdirSync(path.dirname(paths.mcp.codex), { recursive: true })
  fs.writeFileSync(paths.mcp.codex, 'model = "keep"\n[mcp_servers.old]\ncommand = "old"\n[mcp_servers.old.env]\nx = "y"\n[features]\nx = true\n')
  return paths
}

for (const copy of [false, true]) {
  test('syncs the core skills and preserves private skills via ' + (copy ? 'copy fallback' : 'links'), t => {
    const paths = fixture(t)
    syncConfig(paths, copy ? { link() { throw new Error('unsupported') } } : undefined)
    for (const root of Object.values(paths.skills)) {
      for (const skill of TEST_SKILLS) {
        assert.equal(fs.lstatSync(path.join(root, skill)).isSymbolicLink(), !copy)
        assert.match(fs.readFileSync(path.join(root, skill, 'SKILL.md'), 'utf8'), new RegExp(`name: ${skill}`))
      }
    }
    assert.equal(fs.readdirSync(paths.skills.claude).length, TEST_SKILLS.length + 6)
  })
}

test('syncs four MCP targets, detects drift read-only, and restores the full batch', t => {
  const paths = fixture(t)
  const before = Object.values(paths.mcp).map(file => fs.readFileSync(file, 'utf8'))
  assert.equal(inspectConfig(paths).status.driftDetected, true)
  assert.equal(fs.existsSync(paths.backupRoot), false)
  const status = syncConfig(paths)
  assert.ok(status.lastBackupDir)
  assert.deepEqual(readJson(paths.mcp.claude), { keep: 1, mcpServers: {
    pencil: { command: 'pencil', args: ['claude'] }, other: { command: 'claude-only', args: [] }
  } })
  assert.deepEqual(readJson(paths.mcp.antigravity), { keep: 2, mcpServers: { pencil: { command: 'pencil', args: ['base'] } } })
  assert.deepEqual(readJson(paths.mcp.orca), { keep: 3, servers: [{ id: 'one', name: 'pencil', command: 'pencil', args: ['base'] }] })
  assert.match(fs.readFileSync(paths.mcp.codex, 'utf8'), /^model = "keep"\n\[features\]\nx = true\n\[mcp_servers\."pencil"\]/)
  assert.equal(inspectConfig(paths).changes.length, 0)
  assert.equal(rollbackConfig(paths, 'latest').dryRun, true)
  assert.equal(readJson(paths.mcp.claude).mcpServers.pencil.command, 'pencil')
  rollbackConfig(paths, 'latest', true)
  assert.deepEqual(Object.values(paths.mcp).map(file => fs.readFileSync(file, 'utf8')), before)
  assert.equal(fs.existsSync(path.join(paths.skills.codex, 'plan')), false)
})

test('rejects plaintext credentials, including nested override fields', () => {
  for (const key of ['apiKey', 'ACCESS_TOKEN', 'secret', 'password']) {
    assert.throws(() => validateManifest({ servers: { one: { overrides: { orca: { env: { [key]: 'literal' } } } } } }),
      /Plaintext credential/)
  }
  assert.throws(() => validateManifest({ servers: { one: { args: ['--token=literal'] } } }), /Plaintext credential/)
})

test('syncs rules from AGENTS.md + profiles across clients and managed codex accounts with full IDs and secret-safe rollback protection', t => {
  const paths = fixture(t)
  fs.mkdirSync(paths.profilesDir, { recursive: true })
  fs.writeFileSync(paths.rulesSource, '# AGENTS.md\n唯一正本规则。\n', 'utf8')
  fs.writeFileSync(path.join(paths.profilesDir, 'claude.md'), '# Claude 补充\n', 'utf8')
  fs.writeFileSync(path.join(paths.profilesDir, 'codex.md'), '# Codex 补充\n', 'utf8')
  fs.writeFileSync(path.join(paths.profilesDir, 'antigravity.md'), '# Antigravity 补充\n', 'utf8')
  // Two accounts sharing the exact same 8-char prefix must both sync without collision.
  const accA = path.join(paths.codexAccountsDir, 'samepref-1111', 'home')
  const accB = path.join(paths.codexAccountsDir, 'samepref-2222', 'home')
  fs.mkdirSync(accA, { recursive: true })
  fs.mkdirSync(accB, { recursive: true })
  fs.writeFileSync(path.join(accA, 'AGENTS.md'), 'old-a', 'utf8')
  fs.writeFileSync(path.join(accB, 'AGENTS.md'), 'old-b', 'utf8')
  fs.mkdirSync(path.dirname(paths.opencodeRules), { recursive: true })

  const beforeStatus = inspectConfig(paths).status
  assert.equal(beforeStatus.driftDetected, true)
  assert.equal(beforeStatus.rules['codex:samepref-1111'].ok, false)
  assert.equal(beforeStatus.rules['codex:samepref-2222'].ok, false)

  const afterStatus = syncConfig(paths)
  assert.equal(afterStatus.rules.claude.ok, true)
  assert.equal(afterStatus.rules.codex.ok, true)
  assert.equal(afterStatus.rules.antigravity.ok, true)
  assert.equal(afterStatus.rules['codex:samepref-1111'].ok, true)
  assert.equal(afterStatus.rules['codex:samepref-2222'].ok, true)
  assert.equal(afterStatus.rules.opencode.ok, true)
  assert.match(fs.readFileSync(path.join(accB, 'AGENTS.md'), 'utf8'), /唯一正本规则[\s\S]*# Codex 补充/)

  // Even if AGENTS.md is later missing, rollback allowlist remains intact.
  fs.rmSync(paths.rulesSource)
  rollbackConfig(paths, 'latest', true)
  assert.equal(fs.readFileSync(path.join(accA, 'AGENTS.md'), 'utf8'), 'old-a')
  assert.equal(fs.readFileSync(path.join(accB, 'AGENTS.md'), 'utf8'), 'old-b')

  // Secret-bearing target: backup persists redacted copy and refuses destructive rollback.
  fs.writeFileSync(paths.rulesSource, '# AGENTS.md\n唯一正本规则。\n', 'utf8')
  savePoolAtomic(paths.mcp.claude, { env: { ANTHROPIC_AUTH_TOKEN: 'real-secret-token-value-123456' }, mcpServers: { old: {} } })
  const secretStatus = syncConfig(paths)
  for (const name of fs.readdirSync(secretStatus.lastBackupDir)) {
    const content = fs.readFileSync(path.join(secretStatus.lastBackupDir, name), 'utf8')
    assert.equal(/real-secret-token-value-123456/.test(content), false)
  }
  assert.throws(() => rollbackConfig(paths, 'latest', true), /Cannot rollback redacted backup entry/)
})

test('applySkillFrontmatterOverlay enforces allowlist idempotently and config-sync applies + rolls back overlays', t => {
  const base = '---\nname: demo\ndescription: demo skill\n---\n\n# Demo\n'
  const disabled = applySkillFrontmatterOverlay(base, { modelInvoked: false })
  assert.match(disabled, /^disable-model-invocation: true$/m)
  assert.equal(applySkillFrontmatterOverlay(disabled, { modelInvoked: false }), disabled)
  const enabled = applySkillFrontmatterOverlay(disabled, { modelInvoked: true })
  assert.equal(enabled, base)
  assert.equal(applySkillFrontmatterOverlay(enabled, { modelInvoked: true }), base)

  const paths = fixture(t)
  // Simulate how (currently disabled) becoming enabled and plan (currently enabled) becoming disabled.
  fs.writeFileSync(
    path.join(paths.skillRoot, 'to-spec', 'SKILL.md'),
    '---\nname: to-spec\ndescription: spec\ndisable-model-invocation: true\n---\nbody\n'
  )
  savePoolAtomic(paths.skillsManifest, {
    version: 1,
    overlayMode: 'enforce-model-invoked-allowlist',
    maxModelInvoked: 12,
    modelInvoked: ['tdd', 'grilling'],
    enableList: TEST_SKILLS
  })
  const before = inspectConfig(paths).status
  assert.equal(before.driftDetected, true)
  assert.equal(before.skillOverlays.some(item => item.name === 'plan' && item.drift), true)

  const after = syncConfig(paths)
  assert.equal(after.skillOverlays.every(item => item.ok), true)
  const summary = summarizeConfigStatus(after)
  assert.equal(summary.overlaysDrifted, 0)
  assert.equal(summary.agents.claude.skillsCount, TEST_SKILLS.length)
  assert.match(fs.readFileSync(path.join(paths.skillRoot, 'plan', 'SKILL.md'), 'utf8'), /^disable-model-invocation: true$/m)
  assert.doesNotMatch(fs.readFileSync(path.join(paths.skillRoot, 'tdd', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
  assert.equal(inspectConfig(paths).changes.length, 0)

  rollbackConfig(paths, 'latest', true)
  assert.doesNotMatch(fs.readFileSync(path.join(paths.skillRoot, 'plan', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
})

test('externalOnDemandSkills is parsed with default [] and unregisteredDiskSkills flags only unknown disk skills', t => {
  const paths = fixture(t)
  for (const name of ['jiyu', 'mystery-skill']) {
    const directory = path.join(paths.skillRoot, name)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: on-demand ${name}\n---\nbody\n`)
  }
  savePoolAtomic(paths.skillsManifest, {
    version: 1,
    overlayMode: 'enforce-model-invoked-allowlist',
    maxModelInvoked: 12,
    modelInvoked: [],
    enableList: TEST_SKILLS,
    externalOnDemandSkills: ['jiyu']
  })
  const manifest = loadSkillsManifest(paths)
  assert.deepEqual(manifest.externalOnDemandSkills, ['jiyu'])
  const status = inspectConfig(paths).status
  assert.deepEqual(status.unregisteredDiskSkills, ['mystery-skill'])

  savePoolAtomic(paths.skillsManifest, {
    version: 1,
    enableList: TEST_SKILLS,
    externalOnDemandSkills: ['jiyu', 'mystery-skill']
  })
  assert.deepEqual(loadSkillsManifest(paths).externalOnDemandSkills, ['jiyu', 'mystery-skill'])
  assert.deepEqual(inspectConfig(paths).status.unregisteredDiskSkills, [])

  fs.rmSync(paths.skillsManifest)
  savePoolAtomic(paths.skillsManifest, { version: 1, enableList: TEST_SKILLS })
  assert.deepEqual(loadSkillsManifest(paths).externalOnDemandSkills, [])
  assert.deepEqual(inspectConfig(paths).status.unregisteredDiskSkills, ['jiyu', 'mystery-skill'])
})

test('production skills-manifest respects model-invoked cap and vendor lock structure', () => {
  const realPaths = configPaths()
  const manifest = loadSkillsManifest(realPaths)
  assert.ok(manifest)
  assert.ok(manifest.modelInvoked.length >= 8 && manifest.modelInvoked.length <= manifest.maxModelInvoked)
  assert.ok(manifest.enableList.length >= coreSkills.length)
  assert.ok(Object.keys(manifest.vendorRepos ?? {}).length >= 3)
})

