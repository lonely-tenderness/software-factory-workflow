import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { recordDispatchMetric } from './factory-metrics.mjs'
import { matchCodexUsageSession, matchCodexUsageSessionDetailed, settleDispatch } from './settle-dispatch.mjs'

test('matchCodexUsageSession picks matching time window and worktree', () => {
  const usage = {
    sessions: [
      {
        sessionId: 'sess-old',
        firstTimestamp: '2026-12-20T01:00:00.000Z',
        lastTimestamp: '2026-12-20T01:02:00.000Z',
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'repo::D:/Other',
        totalInputTokens: 1000,
        totalCachedInputTokens: 500,
        totalOutputTokens: 100,
        totalReasoningOutputTokens: 20,
        totalTokens: 1100
      },
      {
        sessionId: 'sess-match',
        firstTimestamp: '2026-12-26T10:00:05.000Z',
        lastTimestamp: '2026-12-26T10:01:00.000Z',
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'repo::D:/Projects/video-factory-studio',
        totalInputTokens: 20000,
        totalCachedInputTokens: 15000,
        totalOutputTokens: 800,
        totalReasoningOutputTokens: 120,
        totalTokens: 20800
      }
    ]
  }
  const hit = matchCodexUsageSession(usage, {
    startedAt: '2026-12-26T10:00:00.000Z',
    settledAt: '2026-12-26T10:01:10.000Z',
    workspace: 'id::D:/Projects/video-factory-studio',
    model: 'gpt-6.2-sol'
  })
  assert.equal(hit.sessionId, 'sess-match')
  assert.equal(hit.totalTokens, 20800)
  assert.equal(hit.cachedInputTokens, 15000)

  const mismatch = matchCodexUsageSession(usage, {
    startedAt: '2026-12-26T10:00:00.000Z',
    settledAt: '2026-12-26T10:01:10.000Z',
    workspace: 'id::D:/Projects/completely-different-repo',
    model: 'gpt-6.3-astra'
  })
  assert.equal(mismatch, null)
})

test('settleDispatch backfills runtime model/effort, Orca codex tokens, weekly summary, and releases worker', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-test-'))
  try {
    const metricsFile = path.join(tmpDir, 'task-metrics.json')
    const summaryFile = path.join(tmpDir, 'weekly-summary.json')
    const usageFile = path.join(tmpDir, 'orca-codex-usage.json')
    const logFile = path.join(tmpDir, 'dispatch-log.jsonl')
    const now = new Date()
    const startedAt = new Date(now.getTime() - 25000).toISOString()

    recordDispatchMetric({
      dispatchId: 'ctx_test_001',
      taskId: 'task_test_001',
      startedAt,
      agent: 'codex',
      role: 'reviewer',
      preset: 'review',
      scale: 'small'
    }, { metricsFile })

    fs.writeFileSync(usageFile, JSON.stringify({
      sessions: [{
        sessionId: 's1',
        firstTimestamp: startedAt,
        lastTimestamp: now.toISOString(),
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'id::D:/Projects/video-factory-studio',
        totalInputTokens: 50000,
        totalCachedInputTokens: 40000,
        totalOutputTokens: 1200,
        totalReasoningOutputTokens: 200,
        totalTokens: 51200
      }]
    }), 'utf8')

    let released = null
    const res = settleDispatch({
      dispatchId: 'ctx_test_001',
      outcome: 'succeeded',
      evidence: 'pytest 20/20 passed',
      metricsFile,
      summaryFile,
      usageFile,
      refreshBrief: false,
      cache: { factoryCacheDir: tmpDir, logFile },
      inspectRunner: () => JSON.stringify({
        ok: true,
        result: {
          workspace: 'id::D:/Projects/video-factory-studio',
          settings: { runtime: { model: 'gpt-6.2-sol', effort: 'low' } }
        }
      }),
      releaseRunner: args => {
        released = args
        return { attempted: true, ok: true, status: 0 }
      }
    })

    assert.equal(res.ok, true)
    assert.equal(res.autoUsageMatched, true)
    assert.equal(res.metric.model, 'gpt-6.2-sol')
    assert.equal(res.metric.effort, 'low')
    assert.equal(res.metric.tokens.total, 51200)
    assert.equal(res.metric.tokens.cachedInput, 40000)
    assert.equal(res.metric.cacheHitRate, 0.8)
    assert.deepEqual(released, ['orchestration', 'worker-release', '--dispatch', 'ctx_test_001'])

    const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'))
    assert.equal(summary.totals.knownTotalTokens, 51200)
    assert.equal(summary.totals.avgKnownTotalTokens, 51200)
    assert.equal(summary.totals.attributedTokenTaskCount, 1)
    assert.equal(summary.totals.unattributedTokenTaskCount, 0)
    assert.equal(summary.byEffort.low.taskCount, 1)
    assert.equal(summary.byPreset.review.knownTotalTokens, 51200)
    assert.equal(res.metric.usageSessionId, 's1')
    assert.equal(res.metric.tokenAttribution, 'orca-codex-usage')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('matchCodexUsageSessionDetailed rejects concurrent ambiguity, prefix collision, claimed sessions, and missing workspace', () => {
  const usage = {
    sessions: [
      {
        sessionId: 's-a',
        firstTimestamp: '2026-12-26T10:00:05.000Z',
        lastTimestamp: '2026-12-26T10:01:00.000Z',
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'repo::D:/Projects/SAAS',
        totalInputTokens: 1000,
        totalCachedInputTokens: 500,
        totalOutputTokens: 200,
        totalReasoningOutputTokens: 0,
        totalTokens: 1200
      },
      {
        sessionId: 's-b',
        firstTimestamp: '2026-12-26T10:00:10.000Z',
        lastTimestamp: '2026-12-26T10:01:05.000Z',
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'repo::D:/Projects/SAAS',
        totalInputTokens: 2000,
        totalCachedInputTokens: 1000,
        totalOutputTokens: 300,
        totalReasoningOutputTokens: 0,
        totalTokens: 2300
      },
      {
        sessionId: 's-prefix',
        firstTimestamp: '2026-12-26T10:00:05.000Z',
        lastTimestamp: '2026-12-26T10:01:00.000Z',
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'repo::D:/Projects/SAAS-backup',
        totalInputTokens: 9000,
        totalCachedInputTokens: 0,
        totalOutputTokens: 100,
        totalReasoningOutputTokens: 0,
        totalTokens: 9100
      }
    ]
  }
  const base = {
    startedAt: '2026-12-26T10:00:00.000Z',
    settledAt: '2026-12-26T10:01:10.000Z',
    workspace: 'id::D:/Projects/SAAS',
    model: 'gpt-6.2-sol'
  }
  const ambiguous = matchCodexUsageSessionDetailed(usage, base)
  assert.equal(ambiguous.match, null)
  assert.equal(ambiguous.reason, 'ambiguous_concurrent_sessions')
  assert.equal(ambiguous.candidateCount, 2)

  // Claiming s-a leaves s-b uniquely attributable.
  const unique = matchCodexUsageSessionDetailed(usage, { ...base, claimedSessionIds: ['s-a'] })
  assert.equal(unique.match.sessionId, 's-b')
  assert.equal(unique.reason, 'unique_match')

  // Claiming both prevents duplicate attribution.
  const dup = matchCodexUsageSessionDetailed(usage, { ...base, claimedSessionIds: ['s-a', 's-b'] })
  assert.equal(dup.match, null)
  assert.equal(dup.reason, 'no_matching_session')

  // Prefix-only match must never cross-attribute SAAS-backup to SAAS.
  const noPrefix = matchCodexUsageSessionDetailed({ sessions: [usage.sessions[2]] }, base)
  assert.equal(noPrefix.match, null)

  // Missing workspace never blindly matches.
  const noWs = matchCodexUsageSessionDetailed(usage, { ...base, workspace: '' })
  assert.equal(noWs.match, null)
  assert.equal(noWs.reason, 'missing_workspace')
})

test('matchCodexUsageSessionDetailed tiebreaks by firstTimestamp and admits mixed-model sessions', () => {
  const usage = {
    sessions: [
      {
        // Long-running unrelated session spanning the whole window.
        sessionId: 's-longrun',
        firstTimestamp: '2026-12-26T06:00:00.000Z',
        lastTimestamp: '2026-12-26T10:01:00.000Z',
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'repo::D:/Projects/SAAS',
        totalInputTokens: 90000,
        totalCachedInputTokens: 0,
        totalOutputTokens: 900,
        totalReasoningOutputTokens: 0,
        totalTokens: 90900
      },
      {
        // Real worker session: mixed models cannot disprove the model match.
        sessionId: 's-worker',
        firstTimestamp: '2026-12-26T10:00:08.000Z',
        lastTimestamp: '2026-12-26T10:00:55.000Z',
        primaryModel: 'Mixed models',
        primaryWorktreeId: 'repo::D:/Projects/SAAS',
        totalInputTokens: 20000,
        totalCachedInputTokens: 15000,
        totalOutputTokens: 800,
        totalReasoningOutputTokens: 120,
        totalTokens: 20800
      }
    ]
  }
  const base = {
    startedAt: '2026-12-26T10:00:00.000Z',
    settledAt: '2026-12-26T10:01:10.000Z',
    workspace: 'id::D:/Projects/SAAS',
    model: 'gpt-6.2-sol'
  }
  const res = matchCodexUsageSessionDetailed(usage, base)
  assert.equal(res.match.sessionId, 's-worker')
  assert.equal(res.reason, 'unique_match')
  assert.equal(res.match.totalTokens, 20800)

  // Two sessions starting near the dispatch stay ambiguous: no guessing.
  const concurrent = {
    sessions: [
      { ...usage.sessions[1], sessionId: 's-w1', firstTimestamp: '2026-12-26T10:00:05.000Z' },
      { ...usage.sessions[1], sessionId: 's-w2', firstTimestamp: '2026-12-26T10:00:20.000Z', totalTokens: 999 }
    ]
  }
  const amb = matchCodexUsageSessionDetailed(concurrent, base)
  assert.equal(amb.match, null)
  assert.equal(amb.reason, 'ambiguous_concurrent_sessions')
  assert.deepEqual(amb.candidateSessionIds.sort(), ['s-w1', 's-w2'])

  // Decisive firstTimestamp gap resolves to the closer session.
  const spaced = {
    sessions: [
      { ...usage.sessions[1], sessionId: 's-early', firstTimestamp: '2026-12-26T09:55:00.000Z' },
      { ...usage.sessions[1], sessionId: 's-real', firstTimestamp: '2026-12-26T10:00:10.000Z' }
    ]
  }
  const pick = matchCodexUsageSessionDetailed(spaced, base)
  assert.equal(pick.match.sessionId, 's-real')
  assert.equal(pick.reason, 'closest_first_timestamp')
})

test('settleDispatch marks non-codex and duplicate codex sessions as unattributed without filling zero', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-unattr-'))
  try {
    const metricsFile = path.join(tmpDir, 'task-metrics.json')
    const summaryFile = path.join(tmpDir, 'weekly-summary.json')
    const usageFile = path.join(tmpDir, 'orca-codex-usage.json')
    const logFile = path.join(tmpDir, 'dispatch-log.jsonl')
    const now = new Date()
    const startedAt = new Date(now.getTime() - 10000).toISOString()

    fs.writeFileSync(usageFile, JSON.stringify({
      sessions: [{
        sessionId: 's-once',
        firstTimestamp: startedAt,
        lastTimestamp: now.toISOString(),
        primaryModel: 'gpt-6.2-sol',
        primaryWorktreeId: 'id::D:/Projects/SAAS',
        totalInputTokens: 10000,
        totalCachedInputTokens: 5000,
        totalOutputTokens: 500,
        totalReasoningOutputTokens: 0,
        totalTokens: 10500
      }]
    }), 'utf8')

    recordDispatchMetric({ dispatchId: 'ctx_dsh', startedAt, agent: 'dsh' }, { metricsFile })
    const dshRes = settleDispatch({
      dispatchId: 'ctx_dsh',
      outcome: 'succeeded',
      evidence: 'ok',
      metricsFile,
      summaryFile,
      usageFile,
      refreshBrief: false,
      releaseWorker: false,
      cache: { factoryCacheDir: tmpDir, logFile },
      inspectRunner: () => JSON.stringify({ ok: true, result: { workspace: 'id::D:/Projects/SAAS', settings: { runtime: {} } } })
    })
    assert.equal(dshRes.autoUsageMatched, false)
    assert.equal(dshRes.autoUsageReason, 'non_codex_agent')
    assert.equal(dshRes.metric.tokenAttribution, 'unattributed')
    assert.equal(dshRes.metric.tokens.total, 'UNKNOWN')

    // Missing / UNKNOWN agent must also never be attributed to Codex usage.
    const unknownAgentRes = settleDispatch({
      dispatchId: 'ctx_unknown_agent',
      outcome: 'succeeded',
      evidence: 'ok',
      metricsFile,
      summaryFile,
      usageFile,
      refreshBrief: false,
      releaseWorker: false,
      cache: { factoryCacheDir: tmpDir, logFile },
      inspectRunner: () => JSON.stringify({ ok: true, result: { workspace: 'id::D:/Projects/SAAS', settings: { runtime: { model: 'gpt-6.2-sol' } } } })
    })
    assert.equal(unknownAgentRes.autoUsageMatched, false)
    assert.equal(unknownAgentRes.autoUsageReason, 'non_codex_agent')
    assert.equal(unknownAgentRes.metric.tokenAttribution, 'unattributed')

    recordDispatchMetric({ dispatchId: 'ctx_c1', startedAt, agent: 'codex' }, { metricsFile })
    recordDispatchMetric({ dispatchId: 'ctx_c2', startedAt, agent: 'codex' }, { metricsFile })
    const inspectCodex = () => JSON.stringify({
      ok: true,
      result: { workspace: 'id::D:/Projects/SAAS', settings: { runtime: { model: 'gpt-6.2-sol', effort: 'low' } } }
    })
    const c1 = settleDispatch({
      dispatchId: 'ctx_c1', outcome: 'succeeded', evidence: 'ok',
      metricsFile, summaryFile, usageFile, refreshBrief: false, releaseWorker: false,
      cache: { factoryCacheDir: tmpDir, logFile }, inspectRunner: inspectCodex
    })
    const c2 = settleDispatch({
      dispatchId: 'ctx_c2', outcome: 'succeeded', evidence: 'ok',
      metricsFile, summaryFile, usageFile, refreshBrief: false, releaseWorker: false,
      cache: { factoryCacheDir: tmpDir, logFile }, inspectRunner: inspectCodex
    })
    assert.equal(c1.autoUsageMatched, true)
    assert.equal(c1.metric.usageSessionId, 's-once')
    assert.equal(c2.autoUsageMatched, false)
    assert.equal(c2.metric.tokenAttribution, 'unattributed')
    assert.equal(c2.metric.tokens.total, 'UNKNOWN')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
