import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  appendDevLog,
  buildBriefMarkdown,
  defaultAmCli,
  findPrivateLeaks,
  loadDevLog,
  summarizeOrcaCodexUsage,
  updateFactoryBrief
} from './update-factory-brief.mjs'

test('appendDevLog persists entries newest-first', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-brief-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const logFile = path.join(tmp, 'dev-log.json')
  appendDevLog(logFile, { date: '2026-12-20', area: '测试', title: '记录一', summary: '一', evidence: 'ok' })
  appendDevLog(logFile, { date: '2026-12-26', area: '测试', title: '记录二', summary: '二', evidence: 'ok' })
  const loaded = loadDevLog(logFile)
  assert.equal(loaded.entries.length, 2)
  assert.equal(loaded.entries[0].title, '记录二')
})

test('summarizeOrcaCodexUsage aggregates recent 7d tokens and cache hit rate', () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z')
  const res = summarizeOrcaCodexUsage({
    sessions: [
      {
        lastTimestamp: '2026-12-25T10:00:00.000Z',
        primaryModel: 'gpt-6.2-sol',
        totalInputTokens: 100000,
        totalCachedInputTokens: 80000,
        totalOutputTokens: 2000,
        totalReasoningOutputTokens: 500,
        totalTokens: 102000
      },
      {
        lastTimestamp: '2026-12-01T10:00:00.000Z',
        primaryModel: 'old-model',
        totalInputTokens: 999999,
        totalCachedInputTokens: 0,
        totalOutputTokens: 100,
        totalReasoningOutputTokens: 0,
        totalTokens: 1000099
      }
    ]
  }, { days: 7, nowMs: now })
  assert.equal(res.sessionCount, 1)
  assert.equal(res.totalTokens, 102000)
  assert.equal(res.cacheHitPct, 80)
  assert.equal(res.models[0].model, 'gpt-6.2-sol')
})

test('buildBriefMarkdown includes effort and token sections without worker-pool or private leaks', () => {
  const md = buildBriefMarkdown({
    generatedDate: '2026-12-26',
    driftDetected: false,
    driftedTargets: [],
    staleRunningCount: 0,
    bannedHitsCount: 0,
    coreSkillsCount: 26,
    activeSkillsCount: 30,
    mcpServers: ['pencil'],
    rulesLines: 32,
    rulesTokens: 600,
    scriptsCount: 12,
    hooksCount: 6,
    checkFilesCount: 15,
    weekly: { week: '2026-W52', totals: { taskCount: 3, settledCount: 3, knownTotalTokens: 50000, cacheHitRate: 0.75 } },
    allTime: {
      byEffort: { low: { taskCount: 10, succeededCount: 9, firstPassRate: 0.9, knownTotalTokens: 120000, cacheHitRate: 0.8 } },
      byAgent: { codex: { taskCount: 10, succeededCount: 9, firstPassRate: 0.9, knownTotalTokens: 120000, cacheHitRate: 0.8 } }
    },
    codexUsage: { sessionCount: 5, totalTokens: 250000, cacheHitPct: 82.5, totalReasoning: 4000, models: [{ model: 'gpt-6.2-sol', sessions: 5, input: 240000, cacheHitPct: 82.5, output: 10000, reasoning: 4000, total: 250000 }] },
    recentLogs: [],
    entries: [{ date: '2026-12-26', area: '瘦身', title: '检查 alice_tester 路径', evidence: 'C:\\Users\\alice_tester\\a.txt' }]
  }, { username: 'alice_tester' })

  assert.match(md, /^template: sheet$/m)
  assert.match(md, /^cols: 2$/m)
  assert.match(md, /## A 系统四层架构与仓边界/)
  assert.match(md, /## B 完整协作流程：你跟我怎么配合/)
  assert.match(md, /## C 实时运维健康与八条防线/)
  assert.match(md, /## D 实时 Token 用量与 Effort 量化分布/)
  assert.match(md, /## E 技能调用权限边界：你能主动调 vs AI 自动触发/)
  assert.doesNotMatch(md, /worker-pool 会话池/)
  assert.deepEqual(findPrivateLeaks(md, { username: 'alice_tester' }), [])
})

test('updateFactoryBrief renders real desktop HTML cleanly with zero leaks', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-brief-html-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const logFile = path.join(tmp, 'dev-log.json')
  const outHtml = path.join(tmp, 'brief.html')
  appendDevLog(logFile, { date: '2026-12-26', area: '架构瘦身', title: '精简看板测试', summary: 'ok', evidence: '单测通过' })
  const res = updateFactoryBrief({ logFile, outFile: outHtml, amCli: defaultAmCli, open: false })
  assert.equal(res.ok, true)
  assert.equal(fs.existsSync(outHtml), true)
  const html = fs.readFileSync(outHtml, 'utf8')
  assert.match(html, /系统四层架构与仓边界/)
  assert.match(html, /技能调用权限边界/)
  assert.match(html, /实时 Token 用量与 Effort 量化分布/)

  const beforeCount = loadDevLog(logFile).entries.length
  const dry = updateFactoryBrief({ logFile, outFile: outHtml, dryRun: true, record: { title: '不应落盘', area: '测试' } })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.appended, false)
  assert.equal(loadDevLog(logFile).entries.length, beforeCount)
})
