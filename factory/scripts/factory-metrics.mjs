import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isoWeekId, readJson, saveJsonAtomic, withFileLock } from '../lib/io.mjs'
import { hasPrivateData, sanitizeMetricObject, sanitizeMetricText } from '../lib/redact.mjs'
import { parseCliArgs } from './cli-args.mjs'

export { hasPrivateData, isoWeekId, sanitizeMetricObject, sanitizeMetricText }

export const UNKNOWN = 'UNKNOWN'
export const VALID_SCALES = ['small', 'medium', 'large']
export const VALID_TOKEN_ATTRIBUTIONS = new Set(['explicit', 'orca-codex-usage', 'unattributed'])
const SCALE_ALIASES = Object.assign(Object.create(null), {
  s: 'small', m: 'medium', l: 'large', small: 'small', medium: 'medium', large: 'large'
})
export const defaultStateDir = path.resolve(import.meta.dirname, '../state')
export const defaultTaskMetricsFile = path.join(defaultStateDir, 'task-metrics.json')
export const defaultWeeklySummaryFile = path.join(defaultStateDir, 'weekly-summary.json')

function validToken(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function normalizeTokenValue(value) {
  return validToken(value) ?? UNKNOWN
}

export function normalizeScale(scale) {
  const normalized = typeof scale === 'string' ? scale.trim().toLowerCase() : ''
  return Object.hasOwn(SCALE_ALIASES, normalized) ? SCALE_ALIASES[normalized] : UNKNOWN
}

const VALID_LESSON_TYPES = new Set(['add-check', 'add-skill', 'remove-rule'])

function sanitizeLessonSummary(lesson) {
  if (!lesson || typeof lesson !== 'object') return null
  const type = typeof lesson.type === 'string' ? lesson.type.trim() : ''
  if (!VALID_LESSON_TYPES.has(type)) return null
  const reasonLength = typeof lesson.reasonLength === 'number' && Number.isSafeInteger(lesson.reasonLength)
    ? lesson.reasonLength
    : typeof lesson.reason === 'string' ? lesson.reason.trim().length : 0
  const hasTarget = typeof lesson.hasTarget === 'boolean'
    ? lesson.hasTarget
    : typeof lesson.target === 'string' && lesson.target.trim().length > 0
  return { type, recorded: true, reasonLength, hasTarget }
}

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stringOrUnknown(value) {
  return cleanString(value) ?? UNKNOWN
}

function toIso(value) {
  if (value == null || value === '') return null
  const ms = value instanceof Date ? value.getTime() :
    typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function timestampMs(value) {
  if (value == null || value === '') return NaN
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  return Date.parse(String(value))
}

function dispatchIdOf(input) {
  const dispatchId = input?.dispatchId == null ? '' : String(input.dispatchId).trim()
  if (!dispatchId) throw new Error('dispatchId is required')
  return dispatchId
}

function tasksStore(store) {
  if (!store || typeof store !== 'object' || Array.isArray(store)) throw new Error('Invalid metrics store')
  for (const key of Object.keys(store)) {
    if (!['version', 'updatedAt', 'tasks'].includes(key)) delete store[key]
  }
  store.version = 1
  if (!Array.isArray(store.tasks)) store.tasks = []
  return store.tasks
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

function normalizeTokenAttribution(value, total) {
  const cleaned = cleanString(value)
  if (cleaned && VALID_TOKEN_ATTRIBUTIONS.has(cleaned)) return cleaned
  return typeof total === 'number' ? 'explicit' : 'unattributed'
}

function projectTaskRecord(task) {
  const input = normalizeTokenValue(task?.tokens?.input)
  const cachedInput = normalizeTokenValue(task?.tokens?.cachedInput)
  const output = normalizeTokenValue(task?.tokens?.output)
  const reasoningOutput = normalizeTokenValue(task?.tokens?.reasoningOutput)
  const total = normalizeTokenValue(task?.tokens?.total)
  const cacheHitRate =
    typeof input === 'number' && input > 0 && typeof cachedInput === 'number'
      ? round4(cachedInput / input)
      : null
  const staleReason = cleanString(task?.staleReason)
  return {
    dispatchId: stringOrUnknown(task?.dispatchId),
    taskId: stringOrUnknown(task?.taskId),
    startedAt: toIso(task?.startedAt),
    settledAt: toIso(task?.settledAt),
    scale: normalizeScale(task?.scale),
    agent: stringOrUnknown(task?.agent),
    model: stringOrUnknown(task?.model),
    effort: stringOrUnknown(task?.effort),
    role: stringOrUnknown(task?.role),
    preset: stringOrUnknown(task?.preset),
    tokens: { input, cachedInput, output, reasoningOutput, total },
    tokenAttribution: normalizeTokenAttribution(task?.tokenAttribution, total),
    usageSessionId: cleanString(task?.usageSessionId),
    cacheHitRate,
    durationMs: validToken(task?.durationMs) ?? UNKNOWN,
    outcome: typeof task?.outcome === 'string' ? task.outcome : 'running',
    ...(staleReason ? { staleReason } : {}),
    firstPass: typeof task?.firstPass === 'boolean' ? task.firstPass : null,
    reworkCount: validToken(task?.reworkCount) ?? 0,
    isMistake: Boolean(task?.isMistake),
    lesson: sanitizeLessonSummary(task?.lesson)
  }
}

function saveTasks(store, tasks, save) {
  store.tasks = sanitizeMetricObject(tasks.map(projectTaskRecord))
  save()
  return store.tasks
}

export function recordDispatchMetric(input = {}, { metricsFile = defaultTaskMetricsFile } = {}) {
  const dispatchId = dispatchIdOf(input)
  return withFileLock(metricsFile, (store, save) => {
    const tasks = tasksStore(store)
    const existing = tasks.find(task => task?.dispatchId === dispatchId)
    const settled = existing && existing.outcome !== 'running'
    const entry = {
      dispatchId,
      taskId: stringOrUnknown(input.taskId),
      startedAt: existing?.startedAt ?? toIso(input.startedAt) ?? new Date().toISOString(),
      settledAt: settled ? existing.settledAt ?? null : null,
      scale: normalizeScale(input.scale),
      agent: stringOrUnknown(input.agent),
      model: stringOrUnknown(input.model),
      effort: stringOrUnknown(input.effort),
      role: stringOrUnknown(input.role),
      preset: stringOrUnknown(input.preset),
      tokens: {
        input: normalizeTokenValue(input.inputTokens),
        cachedInput: normalizeTokenValue(input.cachedInputTokens),
        output: normalizeTokenValue(input.outputTokens),
        reasoningOutput: normalizeTokenValue(input.reasoningOutputTokens),
        total: normalizeTokenValue(input.totalTokens)
      },
      tokenAttribution: normalizeTokenAttribution(input.tokenAttribution ?? existing?.tokenAttribution, normalizeTokenValue(input.totalTokens)),
      usageSessionId: cleanString(input.usageSessionId) ?? cleanString(existing?.usageSessionId),
      durationMs: settled ? existing.durationMs ?? UNKNOWN : UNKNOWN,
      outcome: settled ? existing.outcome : 'running',
      firstPass: settled ? existing.firstPass ?? null : null,
      reworkCount: validToken(input.reworkCount) ?? validToken(existing?.reworkCount) ?? 0,
      isMistake: typeof input.isMistake === 'boolean' ? input.isMistake : typeof existing?.isMistake === 'boolean' ? existing.isMistake : false,
      lesson: sanitizeLessonSummary(existing?.lesson)
    }
    if (existing) {
      for (const key of ['input', 'cachedInput', 'output', 'reasoningOutput', 'total']) {
        if (entry.tokens[key] === UNKNOWN && typeof existing.tokens?.[key] === 'number') {
          entry.tokens[key] = existing.tokens[key]
        }
      }
      Object.assign(existing, entry)
    } else {
      tasks.push(entry)
    }
    return saveTasks(store, tasks, save).find(task => task.dispatchId === dispatchId)
  })
}

const SETTLED_OUTCOMES = new Set(['succeeded', 'failed', 'blocked'])

export function recordSettleMetric(input = {}, { metricsFile = defaultTaskMetricsFile } = {}) {
  const dispatchId = dispatchIdOf(input)
  const outcome = typeof input.outcome === 'string' ? input.outcome : ''
  if (!SETTLED_OUTCOMES.has(outcome)) throw new Error('outcome must be succeeded, failed or blocked')
  return withFileLock(metricsFile, (store, save) => {
    const tasks = tasksStore(store)
    let entry = tasks.find(task => task?.dispatchId === dispatchId)
    if (!entry) {
      entry = {
        dispatchId,
        taskId: stringOrUnknown(input.taskId),
        startedAt: toIso(input.startedAt),
        settledAt: null,
        scale: normalizeScale(input.scale),
        agent: stringOrUnknown(input.agent),
        model: stringOrUnknown(input.model),
        effort: stringOrUnknown(input.effort),
        role: stringOrUnknown(input.role),
        preset: stringOrUnknown(input.preset),
        tokens: { input: UNKNOWN, cachedInput: UNKNOWN, output: UNKNOWN, reasoningOutput: UNKNOWN, total: UNKNOWN },
        tokenAttribution: 'unattributed',
        usageSessionId: null,
        durationMs: UNKNOWN,
        outcome: 'running',
        firstPass: null,
        reworkCount: 0,
        isMistake: false,
        lesson: null
      }
      tasks.push(entry)
    } else {
      delete entry.taskTitle
      for (const [key, fallback] of [
        ['taskId', stringOrUnknown(input.taskId)],
        ['agent', stringOrUnknown(input.agent)],
        ['model', stringOrUnknown(input.model)],
        ['effort', stringOrUnknown(input.effort)],
        ['role', stringOrUnknown(input.role)],
        ['preset', stringOrUnknown(input.preset)]
      ]) {
        if ((entry[key] === undefined || entry[key] === UNKNOWN) && fallback !== UNKNOWN) {
          entry[key] = fallback
        }
      }
      // 运行态实测到的 model/effort 优先覆盖初始值
      if (input.observedModel && cleanString(input.observedModel)) entry.model = cleanString(input.observedModel)
      if (input.observedEffort && cleanString(input.observedEffort)) entry.effort = cleanString(input.observedEffort)
    }
    const settledAt = toIso(input.settledAt) ?? new Date().toISOString()
    const startMs = timestampMs(entry.startedAt)
    const endMs = timestampMs(settledAt)
    entry.settledAt = settledAt
    entry.outcome = outcome
    entry.durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ?
      Math.round(endMs - startMs) : UNKNOWN
    entry.tokens = {
      input: UNKNOWN, cachedInput: UNKNOWN, output: UNKNOWN, reasoningOutput: UNKNOWN, total: UNKNOWN,
      ...(entry.tokens && typeof entry.tokens === 'object' ? entry.tokens : {})
    }
    const incomingSessionId = cleanString(input.usageSessionId)
    const sessionConflict = Boolean(
      incomingSessionId &&
      tasks.some(t => t?.dispatchId !== dispatchId && cleanString(t?.usageSessionId) === incomingSessionId)
    )
    const autoUsageConflict = sessionConflict && input.tokenAttribution === 'orca-codex-usage'
    if (!autoUsageConflict) {
      for (const [field, inputField] of [
        ['input', 'inputTokens'],
        ['cachedInput', 'cachedInputTokens'],
        ['output', 'outputTokens'],
        ['reasoningOutput', 'reasoningOutputTokens'],
        ['total', 'totalTokens']
      ]) {
        const value = validToken(input[inputField])
        if (value !== null) entry.tokens[field] = value
      }
      if (incomingSessionId && !sessionConflict) {
        entry.usageSessionId = incomingSessionId
      }
      entry.tokenAttribution = normalizeTokenAttribution(input.tokenAttribution ?? entry.tokenAttribution, entry.tokens.total)
    } else {
      entry.usageSessionId = null
      entry.tokenAttribution = 'unattributed'
    }
    if (cleanString(input.staleReason)) {
      entry.staleReason = cleanString(input.staleReason)
    } else {
      delete entry.staleReason
    }
    const rework = validToken(input.reworkCount)
    const existingRework = validToken(entry.reworkCount) ?? 0
    entry.reworkCount = rework !== null ? Math.max(rework, existingRework) : existingRework
    entry.isMistake = Boolean(input.isMistake || entry.isMistake)
    entry.lesson = sanitizeLessonSummary(input.lesson !== undefined ? input.lesson : entry.lesson)
    entry.firstPass = outcome === 'succeeded' ? entry.reworkCount === 0 && !entry.isMistake :
      outcome === 'failed' ? false : null
    return saveTasks(store, tasks, save).find(task => task.dispatchId === dispatchId)
  })
}

export function findStaleRunningTasks(storeOrFile = defaultTaskMetricsFile, { maxBusyMinutes = 60, now = Date.now() } = {}) {
  const store = typeof storeOrFile === 'string'
    ? readJson(storeOrFile, { version: 1, tasks: [] })
    : storeOrFile
  const tasks = Array.isArray(store?.tasks) ? store.tasks : []
  const thresholdMs = Math.max(1, Number(maxBusyMinutes) || 60) * 60_000
  return tasks
    .filter(task => {
      if (task?.outcome !== 'running') return false
      const started = timestampMs(task.startedAt)
      return !Number.isFinite(started) || now - started >= thresholdMs
    })
    .map(task => {
      const started = timestampMs(task.startedAt)
      const validTime = Number.isFinite(started)
      return {
        dispatchId: task.dispatchId ?? UNKNOWN,
        agent: task.agent ?? UNKNOWN,
        role: task.role ?? UNKNOWN,
        startedAt: task.startedAt ?? null,
        ageMinutes: validTime ? Math.round((now - started) / 60_000) : null,
        reason: validTime ? 'running_timeout' : 'invalid_startedAt'
      }
    })
}

export function pruneStaleRunningTasks({
  metricsFile = defaultTaskMetricsFile,
  summaryFile = defaultWeeklySummaryFile,
  maxBusyMinutes = 60,
  now = Date.now(),
  outcome = 'blocked',
  dryRun = false,
  activeDispatchIds = null
} = {}) {
  if (!SETTLED_OUTCOMES.has(outcome)) throw new Error('outcome must be succeeded, failed or blocked')
  const thresholdMs = Math.max(1, Number(maxBusyMinutes) || 60) * 60_000
  const settledAt = new Date(now).toISOString()
  const activeSet = new Set(Array.isArray(activeDispatchIds) ? activeDispatchIds : [...(activeDispatchIds ?? [])])

  if (dryRun) {
    const stale = findStaleRunningTasks(metricsFile, { maxBusyMinutes, now })
      .filter(item => !activeSet.has(item.dispatchId))
    return { ok: true, dryRun: true, prunedCount: stale.length, pruned: stale }
  }

  const pruned = withFileLock(metricsFile, (store, save) => {
    const tasks = tasksStore(store)
    const touched = []
    for (const task of tasks) {
      if (task?.outcome !== 'running') continue
      if (activeSet.has(task.dispatchId)) continue
      const started = timestampMs(task.startedAt)
      const validTime = Number.isFinite(started)
      if (validTime && now - started < thresholdMs) continue
      const staleReason = validTime ? 'running_timeout' : 'invalid_startedAt'
      task.outcome = outcome
      task.settledAt = settledAt
      task.durationMs = UNKNOWN
      task.firstPass = outcome === 'failed' ? false : null
      task.tokenAttribution = normalizeTokenAttribution(task.tokenAttribution, normalizeTokenValue(task?.tokens?.total))
      task.staleReason = staleReason
      touched.push({
        dispatchId: task.dispatchId ?? UNKNOWN,
        agent: task.agent ?? UNKNOWN,
        role: task.role ?? UNKNOWN,
        startedAt: task.startedAt ?? null,
        ageMinutes: validTime ? Math.round((now - started) / 60_000) : null,
        reason: staleReason,
        newOutcome: outcome
      })
    }
    if (touched.length > 0) saveTasks(store, tasks, save)
    return touched
  })

  const customStatePath = path.resolve(metricsFile) !== path.resolve(defaultTaskMetricsFile)
  if (pruned.length > 0 && (!customStatePath || summaryFile !== defaultWeeklySummaryFile)) {
    try {
      writeWeeklySummary({ metricsFile, summaryFile })
    } catch {}
  }

  return { ok: true, dryRun: false, prunedCount: pruned.length, pruned }
}

function knownSum(values) {
  let sum = 0
  let known = false
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      sum += value
      known = true
    }
  }
  return { sum: known ? sum : UNKNOWN, known }
}

function isSettled(task) {
  return SETTLED_OUTCOMES.has(task?.outcome)
}

function reworked(task) {
  return (validToken(task?.reworkCount) ?? 0) > 0 || task?.isMistake === true
}

function summarizeTasks(tasks) {
  const settledTasks = tasks.filter(isSettled)
  const firstPassSamples = settledTasks.filter(task => task.firstPass !== null && task.firstPass !== undefined)
  const firstPassCount = settledTasks.filter(task => task.firstPass === true).length
  const reworkTaskCount = settledTasks.filter(reworked).length
  const inputTokens = knownSum(tasks.map(task => task?.tokens?.input))
  const cachedInputTokens = knownSum(tasks.map(task => task?.tokens?.cachedInput))
  const outputTokens = knownSum(tasks.map(task => task?.tokens?.output))
  const totalTokens = knownSum(tasks.map(task => task?.tokens?.total))
  const attributedTokenTaskCount = tasks.filter(task => typeof task?.tokens?.total === 'number' && Number.isFinite(task.tokens.total)).length
  const unattributedTokenTaskCount = tasks.length - attributedTokenTaskCount
  const avgKnownTotalTokens = attributedTokenTaskCount > 0 && typeof totalTokens.sum === 'number'
    ? Math.round(totalTokens.sum / attributedTokenTaskCount)
    : null
  const durations = knownSum(tasks.map(task => task?.durationMs))
  const cacheHitRate =
    typeof inputTokens.sum === 'number' && inputTokens.sum > 0 && typeof cachedInputTokens.sum === 'number'
      ? round4(cachedInputTokens.sum / inputTokens.sum)
      : null
  return {
    taskCount: tasks.length,
    settledCount: settledTasks.length,
    succeededCount: tasks.filter(task => task?.outcome === 'succeeded').length,
    failedCount: tasks.filter(task => task?.outcome === 'failed').length,
    blockedCount: tasks.filter(task => task?.outcome === 'blocked').length,
    runningCount: tasks.filter(task => task?.outcome === 'running').length,
    knownInputTokens: inputTokens.sum,
    knownCachedInputTokens: cachedInputTokens.sum,
    knownOutputTokens: outputTokens.sum,
    knownTotalTokens: totalTokens.sum,
    avgKnownTotalTokens,
    attributedTokenTaskCount,
    unattributedTokenTaskCount,
    cacheHitRate,
    unknownTokenTaskCount: unattributedTokenTaskCount,
    knownDurationMs: durations.sum,
    unknownDurationTaskCount: tasks.filter(task => task?.durationMs === UNKNOWN).length,
    firstPassCount,
    firstPassRate: firstPassSamples.length ? round4(firstPassCount / firstPassSamples.length) : null,
    totalReworks: settledTasks.reduce((sum, task) => sum + (validToken(task?.reworkCount) ?? 0), 0),
    reworkTaskCount,
    reworkRate: settledTasks.length ? round4(reworkTaskCount / settledTasks.length) : null
  }
}

function avgDurationMs(tasks) {
  const durations = tasks.map(task => task?.durationMs).filter(value => typeof value === 'number' && Number.isFinite(value))
  return durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : UNKNOWN
}

function groupSummary(tasks, field) {
  const groups = new Map()
  for (const task of tasks) {
    const key = sanitizeMetricText(cleanString(task?.[field]) ?? UNKNOWN)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(task)
  }
  const result = {}
  for (const [key, groupTasks] of groups) {
    const summary = summarizeTasks(groupTasks)
    result[key] = {
      taskCount: summary.taskCount,
      succeededCount: summary.succeededCount,
      firstPassRate: summary.firstPassRate,
      reworkRate: summary.reworkRate,
      knownTotalTokens: summary.knownTotalTokens,
      avgKnownTotalTokens: summary.avgKnownTotalTokens,
      attributedTokenTaskCount: summary.attributedTokenTaskCount,
      unattributedTokenTaskCount: summary.unattributedTokenTaskCount,
      cacheHitRate: summary.cacheHitRate,
      unknownTokenTaskCount: summary.unknownTokenTaskCount,
      avgDurationMs: avgDurationMs(groupTasks)
    }
  }
  return result
}

export function buildWeeklySummary(store, { week = isoWeekId() } = {}) {
  const tasks = Array.isArray(store) ? store : Array.isArray(store?.tasks) ? store.tasks : []
  const filtered = week === 'all' ? tasks : tasks.filter(task => {
    const stamp = task?.settledAt || task?.startedAt
    const ms = timestampMs(stamp)
    return Number.isFinite(ms) && isoWeekId(new Date(ms)) === week
  })
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    week,
    totals: summarizeTasks(filtered),
    byAgent: groupSummary(filtered, 'agent'),
    byModel: groupSummary(filtered, 'model'),
    byEffort: groupSummary(filtered, 'effort'),
    byPreset: groupSummary(filtered, 'preset'),
    byScale: groupSummary(filtered, 'scale')
  }
}

export function writeWeeklySummary({ metricsFile = defaultTaskMetricsFile, summaryFile = defaultWeeklySummaryFile, week = isoWeekId() } = {}) {
  const store = readJson(metricsFile, { version: 1, updatedAt: null, tasks: [] })
  const summary = sanitizeMetricObject(buildWeeklySummary(store, { week }))
  saveJsonAtomic(summaryFile, summary)
  return summary
}

const USAGE = 'Usage: node factory/scripts/factory-metrics.mjs --weekly [--week YYYY-Www|all] [--metrics-file <path>] [--out <path>] [--json]\n' +
  '       node factory/scripts/factory-metrics.mjs --prune-stale [--max-busy-minutes 60] [--dry-run] [--metrics-file <path>] [--out <path>] [--json]\n' +
  '       node factory/scripts/factory-metrics.mjs --help'

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseCliArgs({ options: {
      weekly: { type: 'boolean' }, week: { type: 'string' },
      'prune-stale': { type: 'boolean' }, 'max-busy-minutes': { type: 'string', default: '60' },
      'dry-run': { type: 'boolean', default: false },
      'metrics-file': { type: 'string', default: defaultTaskMetricsFile },
      out: { type: 'string', default: defaultWeeklySummaryFile },
      json: { type: 'boolean' }, help: { type: 'boolean' }
    } })
    if (values.help) {
      console.log(USAGE)
    } else if (values['prune-stale']) {
      const res = pruneStaleRunningTasks({
        metricsFile: values['metrics-file'],
        summaryFile: values.out,
        maxBusyMinutes: Number(values['max-busy-minutes']) || 60,
        dryRun: Boolean(values['dry-run'])
      })
      console.log(JSON.stringify(res, null, 2))
    } else if (!values.weekly) {
      throw new Error('Choose --weekly or --prune-stale')
    } else {
      const summary = writeWeeklySummary({
        metricsFile: values['metrics-file'], summaryFile: values.out, week: values.week ?? isoWeekId()
      })
      if (values.json) console.log(JSON.stringify(summary, null, 2))
      else console.log(`Weekly summary written: ${values.out}\n${JSON.stringify(summary.totals, null, 2)}`)
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 1
  }
}
