import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runWeeklyRetro, isoWeekLabel, scanRecentSessions, renderRetroDraft } from './weekly-retro.mjs'

test('runWeeklyRetro scans only recent 7-day sessions, redacts secrets, and never modifies rules', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const codexDir = path.join(root, 'codex')
  const claudeDir = path.join(root, 'claude')
  const skillsDir = path.join(root, 'skills')
  const outDir = path.join(root, 'out')
  const agentsMd = path.join(root, 'AGENTS.md')
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(claudeDir, { recursive: true })
  fs.mkdirSync(path.join(skillsDir, 'old-skill'), { recursive: true })
  fs.writeFileSync(agentsMd, '# AGENTS\nline2\n', 'utf8')
  const oldSkillFile = path.join(skillsDir, 'old-skill', 'SKILL.md')
  fs.writeFileSync(oldSkillFile, '# old', 'utf8')

  const nowMs = Date.parse('2026-12-14T12:00:00.000Z')
  const oldTime = new Date(nowMs - 45 * 86400 * 1000)
  fs.utimesSync(oldSkillFile, oldTime, oldTime)

  const recentFile = path.join(codexDir, 'recent.jsonl')
  fs.writeFileSync(
    recentFile,
    [
      '{"role":"user","text":"──── From: RUN:123 (status) ──── 不要误抓代理邮件"}',
      '{"role":"user","text":"不对，不要重复造轮子"}',
      'Unknown argument: --title with ghp_12345678901234567890123456',
      'Command exited with code 1'
    ].join('\n') + '\n',
    'utf8'
  )
  fs.utimesSync(recentFile, new Date(nowMs - 3600 * 1000), new Date(nowMs - 3600 * 1000))

  const ancientFile = path.join(claudeDir, 'ancient.jsonl')
  fs.writeFileSync(ancientFile, 'AssertionError ancient_bug_should_be_ignored\n', 'utf8')
  fs.utimesSync(ancientFile, oldTime, oldTime)

  const res = runWeeklyRetro({
    nowMs,
    days: 7,
    codexDir,
    claudeDir,
    skillsDir,
    agentsMdPath: agentsMd,
    outDir
  })

  assert.equal(res.ok, true)
  assert.equal(res.week, isoWeekLabel(new Date(nowMs)))
  assert.equal(res.scan.scannedBySource.codex, 1)
  assert.equal(res.scan.scannedBySource.claude, 0)
  assert.ok(res.markdown.includes('Unknown argument: --title'))
  assert.ok(!res.markdown.includes('ghp_12345678901234567890123456'))
  assert.ok(!res.markdown.includes('ancient_bug_should_be_ignored'))
  assert.ok(res.markdown.includes('old-skill'))
  assert.ok(res.markdown.includes('不对，不要重复造轮子'))
  assert.ok(!res.markdown.includes('不要误抓代理邮件'))
  assert.ok(res.markdown.includes('严禁由 Agent 自动生成新 Skill'))
  assert.equal(fs.readFileSync(agentsMd, 'utf8'), '# AGENTS\nline2\n')
  assert.ok(fs.existsSync(res.outputPath))
})

test('dispatchStats counts roles in window, falls back on missing log, and flags skew', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-dispatch-'))
  const dispatchLog = path.join(root, 'dispatch-log.jsonl')
  const nowMs = Date.parse('2026-12-14T12:00:00.000Z')

  const mk = (event, role, hoursAgo) =>
    JSON.stringify({ event, role, timestamp: new Date(nowMs - hoursAgo * 3600 * 1000).toISOString() })

  fs.writeFileSync(
    dispatchLog,
    [
      mk('dispatch_started', 'reviewer', 1),
      mk('dispatch_started', 'reviewer', 2),
      mk('dispatch_started', 'reviewer', 3),
      mk('dispatch_started', 'reviewer', 4),
      mk('dispatch_started', 'reviewer', 5),
      mk('dispatch_started', 'builder', 6),
      mk('dispatch_started', null, 7),
      mk('dispatch_started', 'reviewer', 24 * 8),
      mk('other_event', 'reviewer', 1)
    ].join('\n') + '\n',
    'utf8'
  )

  const scan = scanRecentSessions({ home: root, nowMs, days: 7, dispatchLogPath: dispatchLog })
  assert.equal(scan.dispatchStats.total, 7)
  assert.equal(scan.dispatchStats.knownTotal, 6)
  assert.deepEqual(scan.dispatchStats.byRole, { reviewer: 5, builder: 1, unknown: 1 })
  assert.equal(scan.dispatchStats.reviewShare, 0.83)
  assert.equal(scan.dispatchStats.skewed, true)

  const markdown = renderRetroDraft(scan, '2026-W51')
  assert.ok(markdown.includes('## 5. 多智能体派发角色分布'))
  assert.ok(markdown.includes('冷审占比超过 70%'))

  // Missing log file returns zero stats without throwing.
  const empty = scanRecentSessions({ home: root, nowMs, days: 7, dispatchLogPath: path.join(root, 'nope.jsonl') })
  assert.deepEqual(empty.dispatchStats, { total: 0, knownTotal: 0, byRole: {}, reviewShare: 0, skewed: false })
})

test('dispatchStats not skewed when reviewShare is at or below threshold', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-dispatch-bal-'))
  const dispatchLog = path.join(root, 'dispatch-log.jsonl')
  const nowMs = Date.parse('2026-12-14T12:00:00.000Z')
  fs.writeFileSync(
    dispatchLog,
    [
      JSON.stringify({ event: 'dispatch_started', role: 'reviewer', timestamp: new Date(nowMs - 3600 * 1000).toISOString() }),
      JSON.stringify({ event: 'dispatch_started', role: 'builder', timestamp: new Date(nowMs - 7200 * 1000).toISOString() }),
      JSON.stringify({ event: 'dispatch_started', role: 'planner', timestamp: new Date(nowMs - 10800 * 1000).toISOString() })
    ].join('\n') + '\n',
    'utf8'
  )
  const scan = scanRecentSessions({ home: root, nowMs, days: 7, dispatchLogPath: dispatchLog })
  assert.equal(scan.dispatchStats.total, 3)
  assert.equal(scan.dispatchStats.knownTotal, 3)
  assert.equal(scan.dispatchStats.reviewShare, 0.33)
  assert.equal(scan.dispatchStats.skewed, false)
})

test('dispatchStats excludes legacy unknown role entries from reviewShare denominator', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-dispatch-legacy-'))
  const dispatchLog = path.join(root, 'dispatch-log.jsonl')
  const nowMs = Date.parse('2026-12-14T12:00:00.000Z')
  const ts = new Date(nowMs - 3600 * 1000).toISOString()
  const lines = [
    ...Array.from({ length: 20 }, () => JSON.stringify({ event: 'dispatch_started', timestamp: ts })),
    ...Array.from({ length: 4 }, () => JSON.stringify({ event: 'dispatch_started', role: 'reviewer', timestamp: ts })),
    JSON.stringify({ event: 'dispatch_started', role: 'builder', timestamp: ts })
  ]
  fs.writeFileSync(dispatchLog, lines.join('\n') + '\n', 'utf8')
  const scan = scanRecentSessions({ home: root, nowMs, days: 7, dispatchLogPath: dispatchLog })
  assert.equal(scan.dispatchStats.total, 25)
  assert.equal(scan.dispatchStats.knownTotal, 5)
  assert.equal(scan.dispatchStats.reviewShare, 0.8)
  assert.equal(scan.dispatchStats.skewed, true)
  const draft = renderRetroDraft(scan, '2026-W50')
  assert.match(draft, /已排除 20 条历史无 role 记录/)
  assert.match(draft, /冷审占比超过 70%/)
})
