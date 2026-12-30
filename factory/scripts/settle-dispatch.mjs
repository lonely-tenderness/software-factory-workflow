import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readJson } from '../lib/io.mjs'
import { parseCliArgs } from './cli-args.mjs'
import { appendDispatchLog, resolveFactoryCachePaths, resolveOrcaBin } from './dispatch-worker.mjs'
import { validateReworkLessonGate, validateSettleEvidenceGate } from './factory-gates.mjs'
import { defaultTaskMetricsFile, defaultWeeklySummaryFile, recordSettleMetric, writeWeeklySummary } from './factory-metrics.mjs'

export function defaultOrcaCodexUsageFile(env = process.env, home = os.homedir()) {
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming')
  return path.join(appData, 'orca', 'orca-codex-usage.json')
}

function optionalNonNegativeInt(value, label) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    if (!/^\d+$/.test(trimmed)) throw new Error(`Invalid ${label}`)
    const num = Number(trimmed)
    if (!Number.isSafeInteger(num) || num < 0) throw new Error(`Invalid ${label}`)
    return num
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`)
    return value
  }
  throw new Error(`Invalid ${label}`)
}

function inspectWorkerRuntime(dispatchId, { inspectRunner } = {}) {
  const args = ['orchestration', 'worker-show', '--dispatch', dispatchId, '--json']
  try {
    const raw = typeof inspectRunner === 'function'
      ? inspectRunner(args)
      : spawnSync(resolveOrcaBin(), args, { windowsHide: true, encoding: 'utf8', timeout: 10000 })
    const parsed = typeof raw === 'string'
      ? JSON.parse(raw)
      : raw?.stdout ? JSON.parse(String(raw.stdout)) : raw
    const res = parsed?.result ?? parsed ?? {}
    const rt = res?.settings?.runtime ?? {}
    return {
      model: typeof rt.model === 'string' && rt.model.trim() ? rt.model.trim() : null,
      effort: typeof rt.effort === 'string' && rt.effort.trim() ? rt.effort.trim() : null,
      workspace: typeof res.workspace === 'string' ? res.workspace : null
    }
  } catch {
    return { model: null, effort: null, workspace: null }
  }
}

function normalizeWorktreePath(value) {
  if (typeof value !== 'string') return ''
  const stripped = value.includes('::') ? value.slice(value.indexOf('::') + 2) : value
  return stripped.trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

function buildUsageMatch(session) {
  if (!session || typeof session.totalTokens !== 'number' || !Number.isSafeInteger(session.totalTokens) || session.totalTokens <= 0) {
    return null
  }
  return {
    sessionId: session.sessionId ?? null,
    model: session.primaryModel ?? null,
    inputTokens: session.totalInputTokens,
    cachedInputTokens: session.totalCachedInputTokens,
    outputTokens: session.totalOutputTokens,
    reasoningOutputTokens: session.totalReasoningOutputTokens,
    totalTokens: session.totalTokens
  }
}

// Sessions whose primary model is unknown/mixed cannot disprove a model match;
// treating them as hard mismatches loses the worker's real session and lets an
// unrelated same-worktree session steal the attribution.
const USAGE_MODEL_WILDCARDS = new Set(['mixed models', 'unknown model'])

function isModelCompatible(primaryModel, expectedModel) {
  if (!expectedModel) return true
  if (primaryModel === expectedModel) return true
  const label = typeof primaryModel === 'string' ? primaryModel.trim().toLowerCase() : ''
  return USAGE_MODEL_WILDCARDS.has(label)
}

export function matchCodexUsageSessionDetailed(usageDoc, {
  startedAt, settledAt, workspace, model, sessionId, claimedSessionIds = []
} = {}) {
  const sessions = Array.isArray(usageDoc?.sessions) ? usageDoc.sessions : []
  if (sessions.length === 0) return { match: null, reason: 'empty_usage_doc', candidateCount: 0 }

  const claimed = new Set(Array.isArray(claimedSessionIds) ? claimedSessionIds.filter(Boolean) : [...(claimedSessionIds ?? [])].filter(Boolean))

  if (typeof sessionId === 'string' && sessionId.trim()) {
    const wanted = sessionId.trim()
    if (claimed.has(wanted)) return { match: null, reason: 'session_already_claimed', candidateCount: 0 }
    const exact = sessions.find(s => s?.sessionId === wanted)
    const built = buildUsageMatch(exact)
    return built
      ? { match: built, reason: 'exact_session_id', candidateCount: 1 }
      : { match: null, reason: 'session_id_not_found', candidateCount: 0 }
  }

  const wsPath = normalizeWorktreePath(workspace)
  if (!wsPath) return { match: null, reason: 'missing_workspace', candidateCount: 0 }

  const startMs = Date.parse(startedAt || '')
  const endMs = Date.parse(settledAt || '')
  if (!Number.isFinite(startMs) && !Number.isFinite(endMs)) {
    return { match: null, reason: 'missing_timestamps', candidateCount: 0 }
  }
  const hasRange = Number.isFinite(startMs) && Number.isFinite(endMs)
  const winStart = (Number.isFinite(startMs) ? startMs : endMs) - (hasRange ? 30_000 : 60_000)
  const winEnd = (Number.isFinite(endMs) ? endMs : startMs) + 60_000
  const expectedModel = typeof model === 'string' && model.trim() && model !== 'UNKNOWN' ? model.trim() : null

  const candidates = sessions.filter(s => {
    if (!s || typeof s.totalTokens !== 'number' || !Number.isSafeInteger(s.totalTokens) || s.totalTokens <= 0) return false
    if (s.sessionId && claimed.has(s.sessionId)) return false
    const first = Date.parse(s.firstTimestamp || '')
    const last = Date.parse(s.lastTimestamp || '')
    if (!Number.isFinite(first) || !Number.isFinite(last)) return false
    if (last < winStart || first > winEnd) return false
    // A worker session starts when its dispatch starts; sessions whose first
    // event predates the dispatch by more than 5 minutes are unrelated long
    // runners that merely overlap the settle window.
    if (Number.isFinite(startMs) && first < startMs - 300_000) return false
    if (normalizeWorktreePath(s.primaryWorktreeId) !== wsPath) return false
    if (!isModelCompatible(s.primaryModel, expectedModel)) return false
    return true
  })

  const candidateSessionIds = candidates.slice(0, 10).map(s => s?.sessionId ?? null)

  if (candidates.length === 0) return { match: null, reason: 'no_matching_session', candidateCount: 0 }
  if (candidates.length > 1) {
    // Tiebreak: the real worker session's first event lands closest to the
    // dispatch start. Only accept when the winner is decisively closer, so
    // genuinely concurrent same-workspace sessions still refuse to guess.
    if (Number.isFinite(startMs)) {
      const scored = candidates
        .map(s => ({ s, dist: Math.abs(Date.parse(s.firstTimestamp) - startMs) }))
        .sort((a, b) => a.dist - b.dist)
      if (scored.length > 1 && scored[0].dist + 60_000 <= scored[1].dist) {
        const built = buildUsageMatch(scored[0].s)
        if (built) {
          return { match: built, reason: 'closest_first_timestamp', candidateCount: candidates.length, candidateSessionIds }
        }
      }
    }
    return { match: null, reason: 'ambiguous_concurrent_sessions', candidateCount: candidates.length, candidateSessionIds }
  }
  const built = buildUsageMatch(candidates[0])
  return built
    ? { match: built, reason: 'unique_match', candidateCount: 1 }
    : { match: null, reason: 'invalid_token_payload', candidateCount: 0 }
}

export function matchCodexUsageSession(usageDoc, opts = {}) {
  return matchCodexUsageSessionDetailed(usageDoc, opts).match
}

function releaseSettledWorker(dispatchId, { releaseRunner } = {}) {
  const args = ['orchestration', 'worker-release', '--dispatch', dispatchId]
  if (typeof releaseRunner === 'function') return releaseRunner(args)
  const result = spawnSync(resolveOrcaBin(), args, { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  return {
    attempted: true,
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout ?? '').trim(),
    stderr: String(result.stderr ?? '').trim(),
    ...(result.error ? { error: result.error.message } : {})
  }
}

function triggerBriefRefreshQuiet(skip) {
  if (skip) return
  const briefScript = path.resolve(import.meta.dirname, 'update-factory-brief.mjs')
  if (!fs.existsSync(briefScript)) return
  try {
    const child = spawn(process.execPath, [briefScript, '--quiet'], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore'
    })
    child.unref()
  } catch {}
}

export function settleDispatch({
  dispatchId, outcome, verifyCmd, reason, evidence,
  reworkCount, isMistake = false, lessonType, lessonReason, lessonTarget,
  inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens,
  releaseWorker = true, refreshBrief = true,
  releaseRunner = null, inspectRunner = null,
  usageFile = defaultOrcaCodexUsageFile(),
  metricsFile = defaultTaskMetricsFile,
  summaryFile = defaultWeeklySummaryFile,
  cache = resolveFactoryCachePaths()
}) {
  if (!dispatchId || !['succeeded', 'failed', 'blocked'].includes(outcome)) {
    throw new Error('Dispatch ID and valid outcome required')
  }
  inputTokens = optionalNonNegativeInt(inputTokens, 'input token count')
  cachedInputTokens = optionalNonNegativeInt(cachedInputTokens, 'cached input token count')
  outputTokens = optionalNonNegativeInt(outputTokens, 'output token count')
  reasoningOutputTokens = optionalNonNegativeInt(reasoningOutputTokens, 'reasoning output token count')
  totalTokens = optionalNonNegativeInt(totalTokens, 'total token count')
  reworkCount = optionalNonNegativeInt(reworkCount, 'rework count')

  if (outcome !== 'succeeded' || !verifyCmd) {
    validateSettleEvidenceGate({ outcome, evidence, verifyCmd: null, verification: null, reason })
  }

  const allTasks = readJson(metricsFile, { tasks: [] }).tasks ?? []
  const existingMetric = allTasks.find(entry => entry?.dispatchId === dispatchId)
  const claimedSessionIds = allTasks
    .filter(entry => entry?.dispatchId !== dispatchId && typeof entry?.usageSessionId === 'string' && entry.usageSessionId.trim())
    .map(entry => entry.usageSessionId.trim())
  const existingReworkCount = Number.isSafeInteger(existingMetric?.reworkCount) ? existingMetric.reworkCount : 0
  const effectiveReworkCount = Math.max(reworkCount ?? 0, existingReworkCount)
  const effectiveIsMistake = Boolean(isMistake || existingMetric?.isMistake)
  const lessonGate = validateReworkLessonGate({
    outcome,
    reworkCount: effectiveReworkCount,
    isMistake: effectiveIsMistake,
    lessonType,
    lessonReason,
    lessonTarget
  })

  let verification = null
  if (verifyCmd) {
    const result = spawnSync(verifyCmd, { shell: true, windowsHide: true, encoding: 'utf8', timeout: 60000 })
    verification = {
      ok: result.status === 0,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.error ? { error: result.error.message } : {})
    }
  }
  const evidenceGate = validateSettleEvidenceGate({ outcome, evidence, verifyCmd, verification, reason })
  const timestamp = new Date().toISOString()

  const customStatePath = path.resolve(metricsFile) !== path.resolve(defaultTaskMetricsFile)
  const runtimeInfo = (typeof inspectRunner === 'function' || !customStatePath)
    ? inspectWorkerRuntime(dispatchId, { inspectRunner })
    : { model: null, effort: null, workspace: null }

  let autoUsage = null
  let autoUsageReason = 'explicit_tokens'
  let autoUsageCandidateCount = 0
  let autoUsageCandidateSessionIds = []
  if (totalTokens === undefined) {
    const agent = existingMetric?.agent
    if (agent !== 'codex') {
      autoUsageReason = 'non_codex_agent'
    } else if (!usageFile || !fs.existsSync(usageFile)) {
      autoUsageReason = 'usage_file_missing'
    } else {
      try {
        const detailed = matchCodexUsageSessionDetailed(readJson(usageFile, {}), {
          startedAt: existingMetric?.startedAt,
          settledAt: timestamp,
          workspace: runtimeInfo.workspace,
          model: runtimeInfo.model ?? existingMetric?.model,
          claimedSessionIds
        })
        autoUsage = detailed.match
        autoUsageReason = detailed.reason
        autoUsageCandidateCount = detailed.candidateCount ?? 0
        autoUsageCandidateSessionIds = detailed.candidateSessionIds ?? []
      } catch {
        autoUsageReason = 'usage_read_error'
      }
    }
  }

  const effectiveTotalTokens = totalTokens ?? autoUsage?.totalTokens
  const tokenAttribution = totalTokens !== undefined
    ? 'explicit'
    : autoUsage ? 'orca-codex-usage' : 'unattributed'

  const metric = recordSettleMetric({
    dispatchId,
    taskId: existingMetric?.taskId,
    agent: existingMetric?.agent,
    model: existingMetric?.model,
    effort: existingMetric?.effort,
    observedModel: runtimeInfo.model ?? autoUsage?.model,
    observedEffort: runtimeInfo.effort,
    role: existingMetric?.role,
    preset: existingMetric?.preset,
    outcome,
    settledAt: timestamp,
    inputTokens: inputTokens ?? autoUsage?.inputTokens,
    cachedInputTokens: cachedInputTokens ?? autoUsage?.cachedInputTokens,
    outputTokens: outputTokens ?? autoUsage?.outputTokens,
    reasoningOutputTokens: reasoningOutputTokens ?? autoUsage?.reasoningOutputTokens,
    totalTokens: effectiveTotalTokens,
    tokenAttribution,
    usageSessionId: autoUsage?.sessionId ?? null,
    reworkCount: effectiveReworkCount,
    isMistake: effectiveIsMistake,
    lesson: lessonGate.lesson
  }, { metricsFile })

  if (!customStatePath || summaryFile !== defaultWeeklySummaryFile) {
    try {
      writeWeeklySummary({ metricsFile, summaryFile })
    } catch {}
  }

  appendDispatchLog(cache.logFile, {
    event: 'dispatch_settled',
    dispatchId,
    timestamp,
    outcome,
    agent: metric?.agent,
    model: metric?.model,
    effort: metric?.effort,
    tokens: metric?.tokens,
    reason,
    verification,
    evidenceSummary: evidenceGate.evidenceSummary,
    ...(lessonGate.required ? { lesson: lessonGate.lesson } : {})
  })

  const shouldRelease = Boolean(
    releaseWorker && outcome === 'succeeded' && (typeof releaseRunner === 'function' || !customStatePath)
  )
  const workerRelease = shouldRelease
    ? releaseSettledWorker(dispatchId, { releaseRunner })
    : { attempted: false, skipped: true }

  if (refreshBrief) triggerBriefRefreshQuiet(customStatePath)

  const finalAutoUsageMatched = Boolean(autoUsage && metric?.tokenAttribution === 'orca-codex-usage')
  const finalAutoUsageReason = autoUsage && !finalAutoUsageMatched ? 'session_claimed_under_lock' : autoUsageReason
  const finalTokenAttribution = metric?.tokenAttribution ?? tokenAttribution

  return {
    ok: verification?.ok ?? true,
    dispatchId,
    outcome,
    verification,
    gates: { evidence: evidenceGate, lesson: lessonGate },
    runtimeObserved: runtimeInfo,
    autoUsageMatched: finalAutoUsageMatched,
    autoUsageReason: finalAutoUsageReason,
    autoUsageCandidateCount,
    autoUsageCandidateSessionIds,
    tokenAttribution: finalTokenAttribution,
    metric,
    workerRelease
  }
}

export function formatSettleHelp() {
  return [
    'Usage: node factory/scripts/settle-dispatch.mjs --dispatch-id <id> --outcome <succeeded|failed|blocked> [options]',
    '',
    '  --dispatch-id <id>          Dispatch ID to settle (required).',
    '  --outcome <status>          succeeded | failed | blocked (required).',
    '  --verify-cmd <command>      Optional shell command to verify before settling.',
    '  --evidence <text>           Verification evidence summary.',
    '  --rework-count <n>          Rework count (triggers lesson gate when > 0).',
    '  --mistake                   Mark as mistake-recovery (triggers lesson gate).',
    '  --lesson-type <type>        add-check | add-skill | remove-rule.',
    '  --lesson-reason <text>      Why this lesson was chosen.',
    '  --lesson-target <text>      Optional target check/skill/rule.',
    '  --input-tokens <n>          Optional override; auto-fetched from Orca usage when omitted.',
    '  --output-tokens <n>         Optional override.',
    '  --total-tokens <n>          Optional override.',
    '  --usage-file <path>         Override orca-codex-usage.json path.',
    '  --no-release                Skip automatic worker-release on succeeded settle.',
    '  --no-brief                  Skip background HTML brief refresh.',
    '  --metrics-file <path>       Override task-metrics.json path.',
    '  --json                      Output JSON (default).'
  ].join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const stringOptions = Object.fromEntries([
      'dispatch-id', 'outcome', 'verify-cmd', 'evidence',
      'rework-count', 'lesson-type', 'lesson-reason', 'lesson-target',
      'input-tokens', 'cached-input-tokens', 'output-tokens', 'reasoning-output-tokens', 'total-tokens',
      'reason', 'usage-file', 'metrics-file', 'summary-file'
    ].map(key => [key, { type: 'string' }]))
    const { values } = parseCliArgs({
      options: {
        ...stringOptions,
        mistake: { type: 'boolean', default: false },
        'no-release': { type: 'boolean', default: false },
        'no-brief': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      }
    })
    if (values.help) {
      console.log(formatSettleHelp())
    } else {
      const result = settleDispatch({
        dispatchId: values['dispatch-id'],
        outcome: values.outcome,
        verifyCmd: values['verify-cmd'],
        evidence: values.evidence,
        reworkCount: values['rework-count'],
        isMistake: Boolean(values.mistake),
        lessonType: values['lesson-type'],
        lessonReason: values['lesson-reason'],
        lessonTarget: values['lesson-target'],
        inputTokens: values['input-tokens'],
        cachedInputTokens: values['cached-input-tokens'],
        outputTokens: values['output-tokens'],
        reasoningOutputTokens: values['reasoning-output-tokens'],
        totalTokens: values['total-tokens'],
        reason: values.reason,
        usageFile: values['usage-file'] || defaultOrcaCodexUsageFile(),
        releaseWorker: !values['no-release'],
        refreshBrief: !values['no-brief'],
        metricsFile: values['metrics-file'] || defaultTaskMetricsFile,
        summaryFile: values['summary-file'] || defaultWeeklySummaryFile
      })
      console.log(JSON.stringify(result, null, 2))
      if (!result.ok) process.exitCode = 1
    }
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 1
  }
}
