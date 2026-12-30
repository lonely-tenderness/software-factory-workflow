import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  UNKNOWN,
  buildWeeklySummary,
  findStaleRunningTasks,
  pruneStaleRunningTasks,
  recordDispatchMetric,
  recordSettleMetric
} from './factory-metrics.mjs'

test('factory-metrics records effort, cacheHitRate, byEffort, and byPreset', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-test-'))
  try {
    const metricsFile = path.join(tmpDir, 'task-metrics.json')
    recordDispatchMetric({
      dispatchId: 'd1',
      taskId: 't1',
      startedAt: '2026-12-26T01:00:00.000Z',
      agent: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'low',
      preset: 'review',
      role: 'reviewer',
      scale: 'small'
    }, { metricsFile })
    const settled = recordSettleMetric({
      dispatchId: 'd1',
      outcome: 'succeeded',
      settledAt: '2026-12-26T01:01:00.000Z',
      inputTokens: 10000,
      cachedInputTokens: 7500,
      outputTokens: 500,
      reasoningOutputTokens: 50,
      totalTokens: 10500
    }, { metricsFile })

    assert.equal(settled.effort, 'low')
    assert.equal(settled.cacheHitRate, 0.75)
    assert.equal(settled.durationMs, 60000)

    const store = JSON.parse(fs.readFileSync(metricsFile, 'utf8'))
    const summary = buildWeeklySummary(store, { week: 'all' })
    assert.equal(summary.totals.knownTotalTokens, 10500)
    assert.equal(summary.totals.cacheHitRate, 0.75)
    assert.equal(summary.byEffort.low.taskCount, 1)
    assert.equal(summary.byPreset.review.knownTotalTokens, 10500)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('findStaleRunningTasks detects timed-out running tasks', () => {
  const now = Date.parse('2026-12-26T10:00:00.000Z')
  const stale = findStaleRunningTasks({
    tasks: [
      { dispatchId: 'old', outcome: 'running', startedAt: '2026-12-26T08:00:00.000Z', agent: 'codex' },
      { dispatchId: 'fresh', outcome: 'running', startedAt: '2026-12-26T09:50:00.000Z', agent: 'dsh' },
      { dispatchId: 'done', outcome: 'succeeded', startedAt: '2026-12-26T07:00:00.000Z', agent: 'codex' }
    ]
  }, { maxBusyMinutes: 60, now })
  assert.equal(stale.length, 1)
  assert.equal(stale[0].dispatchId, 'old')
})

test('UNKNOWN tokens never count as zero in averages and pruneStaleRunningTasks settles stale rows cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-prune-'))
  try {
    const metricsFile = path.join(tmpDir, 'task-metrics.json')
    const summaryFile = path.join(tmpDir, 'weekly-summary.json')
    const now = Date.parse('2026-12-26T10:00:00.000Z')

    recordDispatchMetric({ dispatchId: 'd-known', startedAt: '2026-12-26T09:00:00.000Z', agent: 'codex' }, { metricsFile })
    recordSettleMetric({ dispatchId: 'd-known', outcome: 'succeeded', settledAt: '2026-12-26T09:05:00.000Z', totalTokens: 12000 }, { metricsFile })

    recordDispatchMetric({ dispatchId: 'd-unknown', startedAt: '2026-12-26T09:10:00.000Z', agent: 'dsh' }, { metricsFile })
    recordSettleMetric({ dispatchId: 'd-unknown', outcome: 'succeeded', settledAt: '2026-12-26T09:12:00.000Z' }, { metricsFile })

    recordDispatchMetric({ dispatchId: 'd-stale', startedAt: '2026-12-26T07:00:00.000Z', agent: 'antigravity' }, { metricsFile })
    recordDispatchMetric({ dispatchId: 'd-active-long', startedAt: '2026-12-26T07:00:00.000Z', agent: 'codex' }, { metricsFile })
    recordDispatchMetric({ dispatchId: 'd-fresh', startedAt: '2026-12-26T09:50:00.000Z', agent: 'dsh' }, { metricsFile })

    const dry = pruneStaleRunningTasks({ metricsFile, summaryFile, maxBusyMinutes: 60, now, dryRun: true, activeDispatchIds: ['d-active-long'] })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.prunedCount, 1)
    assert.equal(dry.pruned[0].dispatchId, 'd-stale')

    const pruned = pruneStaleRunningTasks({ metricsFile, summaryFile, maxBusyMinutes: 60, now, activeDispatchIds: ['d-active-long'] })
    assert.equal(pruned.prunedCount, 1)
    assert.equal(findStaleRunningTasks(metricsFile, { maxBusyMinutes: 60, now }).filter(s => s.dispatchId !== 'd-active-long').length, 0)

    const store = JSON.parse(fs.readFileSync(metricsFile, 'utf8'))
    const activeLongRow = store.tasks.find(t => t.dispatchId === 'd-active-long')
    assert.equal(activeLongRow.outcome, 'running')

    // Lock-level atomic guard rejects duplicate usageSessionId for auto-attributed codex usage.
    recordSettleMetric({
      dispatchId: 'd-dup-1', outcome: 'succeeded', settledAt: '2026-12-26T09:55:00.000Z',
      totalTokens: 5000, usageSessionId: 'sess-atomic', tokenAttribution: 'orca-codex-usage'
    }, { metricsFile })
    const dupRes = recordSettleMetric({
      dispatchId: 'd-dup-2', outcome: 'succeeded', settledAt: '2026-12-26T09:56:00.000Z',
      totalTokens: 5000, usageSessionId: 'sess-atomic', tokenAttribution: 'orca-codex-usage'
    }, { metricsFile })
    assert.equal(dupRes.usageSessionId, null)
    assert.equal(dupRes.tokenAttribution, 'unattributed')
    assert.equal(dupRes.tokens.total, UNKNOWN)

    const staleRow = store.tasks.find(t => t.dispatchId === 'd-stale')
    assert.equal(staleRow.outcome, 'blocked')
    assert.equal(staleRow.staleReason, 'running_timeout')
    assert.equal(staleRow.durationMs, UNKNOWN)
    assert.equal(staleRow.tokenAttribution, 'unattributed')
    assert.equal(staleRow.firstPass, null)

    const summary = buildWeeklySummary(store, { week: 'all' })
    assert.equal(summary.totals.knownTotalTokens, 12000)
    assert.equal(summary.totals.attributedTokenTaskCount, 1)
    assert.equal(summary.totals.unattributedTokenTaskCount, 4)
    assert.equal(summary.totals.avgKnownTotalTokens, 12000)

    const allUnknownSummary = buildWeeklySummary({ tasks: [staleRow] }, { week: 'all' })
    assert.equal(allUnknownSummary.totals.knownTotalTokens, UNKNOWN)
    assert.equal(allUnknownSummary.totals.avgKnownTotalTokens, null)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
