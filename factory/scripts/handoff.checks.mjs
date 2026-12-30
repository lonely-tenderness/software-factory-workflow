import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildContinuationPrompt,
  buildLaunchArgs,
  createHandoff,
  detectCurrentAgent,
  launchHandoffSession,
  listHandoffs,
  sanitizeSecrets
} from './handoff.mjs'

test('createHandoff writes 4-section markdown, redacts secrets, and avoids overwriting same-day slugs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const secret = 'github_pat_11ABCDEF1234567890abcdef123456'
  const first = createHandoff(
    {
      title: 'Factory V2',
      goal: `完成控制中心并隐藏 ${secret}`,
      files: ['C:/Users/demo/ai-rules/AGENTS.md'],
      done: ['瘦身 AGENTS.md 至 32 行'],
      decisions: ['禁止自动写 Skill'],
      nextVerify: ['node factory/scripts/check-all.mjs --json'],
      createdAt: '2026-12-14T12:00:00.000Z'
    },
    { dir }
  )

  assert.equal(first.ok, true)
  assert.equal(first.redactedSecrets, 1)
  assert.ok(!first.content.includes(secret))
  assert.ok(first.content.includes('[REDACTED_SECRET]'))
  assert.ok(first.content.includes('## 1. 目标'))
  assert.ok(first.content.includes('## 2. 精确绝对路径'))
  assert.ok(first.content.includes('## 3. 已完成工作与已核实决定'))
  assert.ok(first.content.includes('## 4. 下一步与验证命令'))

  const second = createHandoff(
    {
      title: 'Factory V2',
      goal: '第二份同名交接',
      files: ['C:/Users/demo/ai-rules/AGENTS.md'],
      nextVerify: ['node --test'],
      createdAt: '2026-12-14T12:01:00.000Z'
    },
    { dir }
  )
  assert.notEqual(second.filePath, first.filePath)
  assert.equal(listHandoffs({ dir }).length, 2)

  const prompt = buildContinuationPrompt(first.filePath)
  assert.ok(prompt.includes('请接手以下阶段交接单'))
  assert.ok(!prompt.includes(secret))
})

test('createHandoff rejects missing required fields and sanitizeSecrets redacts tokens', () => {
  assert.throws(() => createHandoff({ title: 'x', goal: '', files: ['a'], nextVerify: ['b'] }), /goal is required/)
  assert.throws(() => createHandoff({ title: 'x', goal: 'g', files: [], nextVerify: ['b'] }), /absolute file path/)
  assert.throws(() => createHandoff({ title: 'x', goal: 'g', files: ['a'], nextVerify: [] }), /nextVerify/)
  const s = sanitizeSecrets('sk-1234567890abcdefghijklmnop')
  assert.equal(s.redacted, 1)
  assert.equal(s.text, '[REDACTED_SECRET]')

  const multi = sanitizeSecrets(
    'AKIAIOSFODNN7EXAMPLE xoxb-1234567890-abcdef gho_123456789012345678901234 redis://:supersecret@127.0.0.1:6379/0'
  )
  assert.equal(multi.redacted, 4)
  assert.ok(!multi.text.includes('AKIAIOSFODNN7EXAMPLE'))
  assert.ok(!multi.text.includes('xoxb-1234567890'))
  assert.ok(!multi.text.includes('gho_1234567890'))
  assert.ok(!multi.text.includes('supersecret'))
})

test('launchHandoffSession builds orca agent launch args, supports dry-run and mock launch', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-launch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const created = createHandoff(
    {
      title: 'Session Split',
      goal: '在新会话里接棒收口',
      files: ['C:/Users/demo/ai-rules/AGENTS.md'],
      nextVerify: ['node factory/scripts/check-all.mjs --json'],
      createdAt: '2026-12-14T12:10:00.000Z'
    },
    { dir }
  )

  const dry = launchHandoffSession({
    dir,
    agent: 'codex',
    worktree: 'path:C:/Users/demo/ai-rules',
    model: 'gpt-6.2-sol',
    effort: 'low',
    dryRun: true
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.filePath, path.resolve(created.filePath))
  assert.equal(dry.args[0], 'agent')
  assert.equal(dry.args[1], 'launch')
  assert.ok(dry.args.includes('--agent') && dry.args.includes('codex'))
  assert.ok(dry.args.includes('--effort') && dry.args.includes('low'))
  assert.ok(dry.prompt.includes('在新会话里接棒收口'))

  let captured = null
  const live = launchHandoffSession({
    filePath: created.filePath,
    agent: 'antigravity',
    poolFile: path.join(dir, 'pool.json'),
    orcaBin: 'mock-orca',
    runExec: (bin, args) => {
      captured = { bin, args }
      return JSON.stringify({ ok: true, result: { sessionId: 'sess-123' } })
    }
  })
  assert.equal(live.ok, true)
  assert.equal(captured.bin, 'mock-orca')
  assert.equal(live.launchResult.result.sessionId, 'sess-123')

  assert.throws(() => buildLaunchArgs({ agent: 'unknown', prompt: 'hi' }), /Unsupported --agent/)
  assert.throws(() => buildLaunchArgs({ agent: 'codex', prompt: 'hi', effort: 'low' }), /--effort requires --model/)
})

test('CLI supports --create --launch --dry-run and lists available options on unknown flag', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cli-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const script = path.join(import.meta.dirname, 'handoff.mjs')

  const out = execFileSync(
    process.execPath,
    [
      script,
      '--create',
      '--launch',
      '--dry-run',
      '--dir',
      dir,
      '--title',
      'CLI Launch',
      '--goal',
      '一键交接新开会话',
      '--files',
      'C:/Users/demo/ai-rules/AGENTS.md',
      '--next-verify',
      'node factory/scripts/check-all.mjs --json',
      '--agent',
      'claude',
      '--json'
    ],
    { encoding: 'utf8', windowsHide: true }
  )
  const parsed = JSON.parse(out)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.launch.dryRun, true)
  assert.equal(parsed.launch.agent, 'claude')

  let errOut = ''
  try {
    execFileSync(process.execPath, [script, '--bogus'], { encoding: 'utf8', windowsHide: true })
    assert.fail('expected non-zero exit')
  } catch (error) {
    errOut = String(error.stderr || error.stdout || '')
  }
  assert.match(errOut, /Available options:/)
  assert.match(errOut, /--launch/)
})

test('launchHandoffSession --auto detects agent/cwd, focuses by default, and blocks on busy workers', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-auto-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const poolFile = path.join(dir, 'pool.json')
  fs.writeFileSync(poolFile, JSON.stringify({ sessions: [{ terminal: 'w1', dispatchId: 'ctx_busy1', status: 'busy' }] }))

  const created = createHandoff(
    {
      title: 'Auto Handoff',
      goal: '自动接棒',
      files: ['C:/Users/demo/ai-rules/AGENTS.md'],
      nextVerify: ['node factory/scripts/check-all.mjs --json']
    },
    { dir }
  )

  assert.equal(detectCurrentAgent({ CLAUDECODE: '1' }), 'claude')
  assert.equal(detectCurrentAgent({ CODEX_THREAD_ID: 't1' }), 'codex')
  assert.equal(detectCurrentAgent({ ORCA_AGENT: 'dsh' }), 'dsh')
  assert.equal(detectCurrentAgent({}), 'antigravity')

  const dry = launchHandoffSession({
    filePath: created.filePath,
    auto: true,
    cwd: dir,
    env: { CLAUDECODE: '1' },
    poolFile,
    dryRun: true
  })
  assert.equal(dry.agent, 'claude')
  assert.equal(dry.focus, true)
  assert.ok(dry.args.includes('--focus'))
  assert.equal(dry.worktree, `path:${path.resolve(dir).replaceAll('\\', '/')}`)
  assert.equal(dry.busyWorkers.length, 1)

  assert.throws(
    () =>
      launchHandoffSession({
        filePath: created.filePath,
        auto: true,
        poolFile,
        strictBusy: true,
        allowBusy: false,
        orcaBin: 'mock-orca',
        runExec: () => '{"ok":true}'
      }),
    /Active busy worker\(s\) detected \(ctx_busy1\)/
  )

  const defaultAllowed = launchHandoffSession({
    filePath: created.filePath,
    auto: true,
    poolFile,
    orcaBin: 'mock-orca',
    runExec: () => '{"ok":true}'
  })
  assert.equal(defaultAllowed.ok, true)

  const forced = launchHandoffSession({
    filePath: created.filePath,
    auto: true,
    noFocus: true,
    allowBusy: true,
    poolFile,
    orcaBin: 'mock-orca',
    runExec: () => '{"ok":true}'
  })
  assert.equal(forced.ok, true)
  assert.equal(forced.focus, false)
})
