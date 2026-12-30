import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  BRIEF_REPLY_TEMPLATE,
  applyShellHint,
  buildWorkerStartArgs,
  materializeSpecInput,
  parseDispatchArgs,
  resolveAgentDefaults,
  shouldBalanceAccount
} from './dispatch-worker.mjs'

test('resolveAgentDefaults forces low effort for codex and claude across all presets', () => {
  assert.deepEqual(resolveAgentDefaults({ agent: 'codex', preset: 'review' }), { model: 'gpt-6.2-sol', effort: 'low' })
  assert.deepEqual(resolveAgentDefaults({ agent: 'codex', preset: 'heavy' }), { model: 'gpt-6.3-astra', effort: 'low' })
  assert.deepEqual(resolveAgentDefaults({ agent: 'codex', preset: 'build', scale: 'large' }), { model: 'gpt-6.3-astra', effort: 'low' })
  assert.deepEqual(resolveAgentDefaults({ agent: 'claude', preset: 'review' }), { model: 'claude-sonnet-5-5', effort: 'low' })
  assert.deepEqual(resolveAgentDefaults({ agent: 'dsh', preset: 'build' }), { model: '["cockpit-codex","deepseek-v4-pro"]', effort: null })
  assert.deepEqual(resolveAgentDefaults({ agent: 'devin', preset: 'review' }), { model: null, effort: null })
})

test('parseDispatchArgs injects codex defaults even when overriding review preset agent', () => {
  const opts = parseDispatchArgs(['--preset', 'review', '--agent', 'codex', '--spec', 'Inspect file'])
  assert.equal(opts.agent, 'codex')
  assert.equal(opts.model, 'gpt-6.2-sol')
  assert.equal(opts.effort, 'low')
  assert.equal(opts.worktree, 'current')
  assert.equal(opts.keepOpen, false)
})

test('parseDispatchArgs respects explicit model and effort overrides', () => {
  const opts = parseDispatchArgs(['--preset', 'build', '--agent', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'medium', '--spec', 'Build'])
  assert.equal(opts.model, 'gpt-6.3-astra')
  assert.equal(opts.effort, 'medium')
  assert.ok(opts.name, 'auto-generates worktree name for new-child')
})

test('materializeSpecInput preserves --spec-file and appends 4-part brief reply via derived file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-spec-'))
  try {
    const srcFile = path.join(tmpDir, 'task.md')
    const specsDir = path.join(tmpDir, 'specs')
    fs.writeFileSync(srcFile, '# 任务\n检查模块\n', 'utf8')
    const opts = parseDispatchArgs(['--preset', 'review', '--agent', 'codex', '--spec-file', srcFile])
    const materialized = materializeSpecInput(opts, specsDir)
    assert.equal(materialized.spec, null)
    assert.ok(materialized.derivedSpecFile && fs.existsSync(materialized.derivedSpecFile))
    const text = fs.readFileSync(materialized.derivedSpecFile, 'utf8')
    assert.ok(text.includes('# 任务'))
    assert.ok(text.includes(BRIEF_REPLY_TEMPLATE))

    const argv = buildWorkerStartArgs({ ...opts, ...materialized })
    assert.ok(argv.includes('--spec-file'))
    assert.ok(!argv.includes('--spec'))
    assert.ok(!argv.includes('--keep-open'))
    assert.equal(argv[argv.indexOf('--effort') + 1], 'low')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('shouldBalanceAccount only balances codex and antigravity', () => {
  assert.equal(shouldBalanceAccount({ balanceAccount: true, agent: 'codex' }), true)
  assert.equal(shouldBalanceAccount({ balanceAccount: true, agent: 'antigravity' }), true)
  assert.equal(shouldBalanceAccount({ balanceAccount: true, agent: 'dsh' }), false)
  assert.equal(shouldBalanceAccount({ balanceAccount: false, agent: 'codex' }), false)
})

test('applyShellHint appends shell block to --spec for codex', () => {
  const out = applyShellHint({ agent: 'codex', spec: 'do thing' }, '/tmp/unused')
  assert.ok(out.spec.includes('【Shell 环境】'))
  assert.ok(out.spec.includes('PowerShell 5.1'))
  assert.equal(out.shellKind, 'powershell51')
})

test('applyShellHint throws for disabled agent', () => {
  assert.throws(() => applyShellHint({ agent: 'opencode', spec: 'x' }, '/tmp/unused'), /disabled/)
})

test('applyShellHint leaves unknown agent untouched', () => {
  const out = applyShellHint({ agent: 'muse', spec: 'do thing' }, '/tmp/unused')
  assert.equal(out.spec, 'do thing')
  assert.equal(out.shellHint, null)
})

test('applyShellHint derives spec file containing shell block', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-shell-'))
  try {
    const specsDir = path.join(tmpDir, 'specs')
    const srcFile = path.join(tmpDir, 'task.md')
    fs.writeFileSync(srcFile, '# 任务\n干活\n', 'utf8')
    const out = applyShellHint({ agent: 'dsh', specFile: srcFile }, specsDir)
    assert.notEqual(out.specFile, srcFile)
    const text = fs.readFileSync(out.specFile, 'utf8')
    assert.ok(text.includes('# 任务'))
    assert.ok(text.includes('【Shell 环境】'))
    assert.ok(text.includes('pwsh'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('applyShellHint skips injection for --task dispatches', () => {
  const out = applyShellHint({ agent: 'codex', task: 'task_123' }, '/tmp/unused')
  assert.equal(out.shellHint, null)
  assert.equal(out.shellKind, 'powershell51')
})

test('dispatch-worker source contains no powershell.exe invocation', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, 'dispatch-worker.mjs'), 'utf8')
  assert.ok(!/powershell\.exe/i.test(src))
})
