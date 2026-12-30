import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { appendJsonl, resolveOrcaBin } from '../lib/io.mjs'
export { resolveOrcaBin }
import { formatUnknownOptionError } from './cli-args.mjs'
import { assertCompatibleDispatchMode, validateDispatchGate } from './factory-gates.mjs'
import { defaultTaskMetricsFile, recordDispatchMetric } from './factory-metrics.mjs'

const DISPATCH_OPTIONS = [
  '--preset', '--role', '--deps', '--parent', '--no-brief-reply',
  '--agent', '--model', '--effort', '--worktree', '--name',
  '--task', '--spec', '--spec-file', '--task-title', '--bucket',
  '--spec-ref', '--ticket-ref', '--acceptance', '--goal', '--deliverable', '--scale',
  '--gate-spec', '--gate-spec-file', '--rework-count', '--mistake', '--metrics-file',
  '--trigger', '--keep-open', '--no-keep-open', '--no-balance', '--dry-run', '--json', '--help', '-h'
]

const PRESETS = ['light', 'heavy', 'review', 'research', 'build']

export const AGENT_ROUTING = {
  dsh: {
    default: { model: '["cockpit-codex","deepseek-v4-pro"]', effort: null }
  },
  codex: {
    default: { model: 'gpt-6.2-sol', effort: 'low' },
    heavy: { model: 'gpt-6.3-astra', effort: 'low' },
    large: { model: 'gpt-6.3-astra', effort: 'low' }
  },
  claude: {
    default: { model: 'claude-sonnet-5-5', effort: 'low' }
  },
  devin: {
    default: { model: null, effort: null }
  },
  antigravity: {
    default: { model: null, effort: null }
  }
}

const PRESET_DEFAULTS = {
  light: { agent: 'dsh', role: 'worker', worktree: 'new-child', keepOpen: false },
  heavy: { agent: 'codex', role: 'worker', worktree: 'new-child', keepOpen: false },
  review: { agent: 'dsh', role: 'reviewer', worktree: 'current', keepOpen: false },
  research: { agent: 'dsh', role: 'planner', worktree: 'current', keepOpen: false },
  build: { agent: 'dsh', role: 'builder', worktree: 'new-child', keepOpen: false }
}

export const BRIEF_REPLY_TEMPLATE = [
  '【回写硬约束】worker_done 的 --body 严格控制在 600 字 / 8 行以内，按以下四段固定格式回报，详述请落盘并只附路径：',
  '1. 做了什么：',
  '2. 结论：',
  '3. 改了哪些文件：',
  '4. 还剩什么（或无）：'
].join('\n')

export function resolveFactoryCachePaths(repoRoot = path.resolve(import.meta.dirname, '..', '..')) {
  const factoryCacheDir = path.join(repoRoot, 'factory', '.runtime')
  return {
    factoryCacheDir,
    specsDir: path.join(factoryCacheDir, 'specs'),
    logFile: path.join(factoryCacheDir, 'dispatch-log.jsonl')
  }
}

export function resolveAgentDefaults({ agent, preset, scale } = {}) {
  const table = AGENT_ROUTING[agent]
  if (!table) return { model: null, effort: null }
  const normalizedScale = typeof scale === 'string' ? scale.trim().toLowerCase() : ''
  const tier = (preset && table[preset]) || (normalizedScale && table[normalizedScale]) || table.default
  return { model: tier?.model ?? null, effort: tier?.effort ?? null }
}

export function appendDispatchLog(logFile, entry) {
  appendJsonl(logFile, entry)
}

const AGENT_SHELLS_FILE = path.resolve(import.meta.dirname, '..', 'agent-shells.json')

export function loadAgentShellTable(file = AGENT_SHELLS_FILE) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { agents: {} }
  }
}

export function applyShellHint(options, specsDir) {
  const entry = loadAgentShellTable().agents?.[options.agent] ?? null
  if (entry?.disabled) {
    throw new Error(`agent "${options.agent}" is disabled in agent-shells.json: ${entry.reason ?? 'no reason given'}`)
  }
  const hint = typeof entry?.hint === 'string' && entry.hint.trim() ? entry.hint.trim() : null
  const shellKind = entry?.shell ?? null
  if (!hint || options.task) return { ...options, shellHint: null, shellKind }
  const block = `\n\n【Shell 环境】\n${hint}\n`
  if (options.spec) {
    return { ...options, spec: `${options.spec.trimEnd()}${block}`, shellHint: hint, shellKind }
  }
  if (options.specFile) {
    if (options.dryRun) return { ...options, shellHint: hint, shellKind }
    if (options.derivedSpecFile && options.derivedSpecFile !== path.join(specsDir, 'dry-run-spec.md')) {
      fs.appendFileSync(options.derivedSpecFile, block, 'utf8')
      return { ...options, shellHint: hint, shellKind }
    }
    fs.mkdirSync(specsDir, { recursive: true })
    pruneOldDerivedSpecs(specsDir)
    const derived = path.join(specsDir, `spec-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}-shell.md`)
    const content = fs.readFileSync(options.specFile, 'utf8')
    fs.writeFileSync(derived, `${content.trimEnd()}${block}`, 'utf8')
    return { ...options, specFile: derived, derivedSpecFile: derived, shellHint: hint, shellKind }
  }
  return { ...options, shellHint: hint, shellKind }
}

function buildDefaultName(options) {
  const slug = (options.taskTitle ?? '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  return `${slug || options.preset || 'worker'}-${suffix}`
}

export function parseDispatchArgs(argv) {
  const options = {
    agent: null,
    role: null,
    preset: null,
    deps: null,
    parent: null,
    briefReply: true,
    model: null,
    effort: null,
    worktree: null,
    name: null,
    task: null,
    spec: null,
    specFile: null,
    taskTitle: null,
    specRef: null,
    ticketRef: null,
    acceptance: null,
    goal: null,
    deliverable: null,
    scale: null,
    gateSpec: null,
    gateSpecFile: null,
    reworkCount: 0,
    isMistake: false,
    metricsFile: defaultTaskMetricsFile,
    bucket: 'gemini',
    keepOpen: null,
    balanceAccount: true,
    trigger: 'direct',
    dryRun: false,
    json: false,
    help: false
  }
  const args = Array.isArray(argv) ? argv : []
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i])
    const eq = raw.indexOf('=')
    const flag = eq === -1 ? raw : raw.slice(0, eq)
    const inline = eq === -1 ? null : raw.slice(eq + 1)
    const take = () => {
      if (inline !== null) return inline
      const next = args[i + 1]
      if (next === undefined || String(next).startsWith('-')) {
        throw new Error(`Missing value for ${flag}`)
      }
      i += 1
      return String(next)
    }
    switch (flag) {
      case '--preset': options.preset = take(); break
      case '--role': options.role = take(); break
      case '--deps':
        options.deps = take()
        if (!Array.isArray(JSON.parse(options.deps))) throw new Error('--deps must be a JSON array')
        break
      case '--parent': options.parent = take(); break
      case '--no-brief-reply': options.briefReply = false; break
      case '--agent': options.agent = take(); break
      case '--model': options.model = take(); break
      case '--effort': options.effort = take(); break
      case '--worktree': options.worktree = take(); break
      case '--name': options.name = take(); break
      case '--task': options.task = take(); break
      case '--spec': options.spec = take(); break
      case '--spec-file': options.specFile = take(); break
      case '--task-title': options.taskTitle = take(); break
      case '--spec-ref': options.specRef = take(); break
      case '--ticket-ref': options.ticketRef = take(); break
      case '--acceptance': options.acceptance = take(); break
      case '--goal': options.goal = take(); break
      case '--deliverable': options.deliverable = take(); break
      case '--scale': options.scale = take(); break
      case '--gate-spec': options.gateSpec = take(); break
      case '--gate-spec-file': options.gateSpecFile = take(); break
      case '--rework-count': {
        const rawCount = take().trim()
        const parsed = /^\d+$/.test(rawCount) ? Number(rawCount) : NaN
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new Error('--rework-count must be a non-negative integer')
        }
        options.reworkCount = parsed
        break
      }
      case '--mistake': options.isMistake = true; break
      case '--metrics-file': options.metricsFile = path.resolve(take()); break
      case '--bucket': options.bucket = take(); break
      case '--trigger': options.trigger = take(); break
      case '--keep-open': options.keepOpen = true; break
      case '--no-keep-open': options.keepOpen = false; break
      case '--no-balance': options.balanceAccount = false; break
      case '--dry-run': options.dryRun = true; break
      case '--json': options.json = true; break
      case '--help': case '-h': options.help = true; break
      default:
        throw new Error(formatUnknownOptionError(raw, DISPATCH_OPTIONS, 'argument'))
    }
  }
  if (!options.help) {
    if (options.preset && !PRESETS.includes(options.preset)) throw new Error('Invalid --preset')
    if (options.preset) {
      const defaults = PRESET_DEFAULTS[options.preset]
      options.agent ??= defaults.agent
      options.role ??= defaults.role
      options.worktree ??= defaults.worktree
      options.keepOpen ??= defaults.keepOpen
    }
    options.role ??= 'worker'
    options.worktree ??= 'new-child'
    options.keepOpen ??= false
    if (!['planner', 'builder', 'reviewer', 'worker'].includes(options.role)) throw new Error('Invalid --role')
    assertCompatibleDispatchMode({ role: options.role, preset: options.preset })
    if (!options.agent) throw new Error('Missing required --agent <id>')

    // 二维路由强制补齐默认模型与最低匹配 effort，堵死跨 preset 覆盖漏配漏洞
    const route = resolveAgentDefaults({ agent: options.agent, preset: options.preset, scale: options.scale })
    if (!options.model && route.model) options.model = route.model
    if (!options.effort && route.effort) options.effort = route.effort

    const sources = [options.task, options.spec, options.specFile].filter(Boolean)
    if (sources.length !== 1) {
      throw new Error('Specify exactly one of --task <id>, --spec <text>, or --spec-file <path>')
    }
    if (options.worktree === 'new-child' && !options.name) {
      options.name = buildDefaultName(options)
    }
  }
  return options
}

function pruneOldDerivedSpecs(specsDir, { maxAgeMs = 24 * 3600_000, maxKeep = 30, now = Date.now() } = {}) {
  try {
    const entries = fs.readdirSync(specsDir)
      .filter(f => /^spec-.*\.md$/.test(f))
      .map(f => {
        const full = path.join(specsDir, f)
        try { return { full, mtimeMs: fs.statSync(full).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    entries.forEach((entry, idx) => {
      if (idx >= maxKeep || now - entry.mtimeMs > maxAgeMs) {
        try { fs.rmSync(entry.full, { force: true }) } catch {}
      }
    })
  } catch {}
}

export function materializeSpecInput(options, specsDir) {
  if (options.task) return { task: options.task, spec: null, specFile: null, derivedSpecFile: null }
  if (options.specFile) {
    const resolved = path.resolve(options.specFile)
    if (!fs.existsSync(resolved)) throw new Error(`Spec file not found: ${resolved}`)
    if (!options.briefReply) return { task: null, spec: null, specFile: resolved, derivedSpecFile: null }
    const content = fs.readFileSync(resolved, 'utf8')
    if (content.includes('【回写硬约束】')) {
      return { task: null, spec: null, specFile: resolved, derivedSpecFile: null }
    }
    if (options.dryRun) {
      return { task: null, spec: null, specFile: resolved, derivedSpecFile: path.join(specsDir, 'dry-run-spec.md') }
    }
    fs.mkdirSync(specsDir, { recursive: true })
    pruneOldDerivedSpecs(specsDir)
    const derived = path.join(specsDir, `spec-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}.md`)
    fs.writeFileSync(derived, `${content.trimEnd()}\n\n${BRIEF_REPLY_TEMPLATE}\n`, 'utf8')
    return { task: null, spec: null, specFile: derived, derivedSpecFile: derived }
  }
  const spec = options.briefReply && !options.spec.includes('【回写硬约束】')
    ? `${options.spec.trimEnd()}\n\n${BRIEF_REPLY_TEMPLATE}`
    : options.spec
  return { task: null, spec, specFile: null, derivedSpecFile: null }
}

export function buildWorkerStartArgs(options) {
  const args = ['orchestration', 'worker-start', '--environment', 'local', '--agent', options.agent]
  if (options.model) args.push('--model', options.model)
  if (options.effort) args.push('--effort', options.effort)
  args.push('--worktree', options.worktree)
  if (options.name) args.push('--name', options.name)
  if (options.deps) args.push('--deps', options.deps)
  if (options.parent) args.push('--parent', options.parent)
  if (options.taskTitle) args.push('--task-title', options.taskTitle)
  if (options.keepOpen) args.push('--keep-open')
  if (options.task) args.push('--task', options.task)
  else if (options.specFile) args.push('--spec-file', path.resolve(options.specFile))
  else if (options.spec) args.push('--spec', options.spec)
  args.push('--json')
  return args
}

export function shouldBalanceAccount(options) {
  return options.balanceAccount && (options.agent === 'codex' || options.agent === 'antigravity')
}

export function extractDispatchIdentifiers(dispatchResult, fallbackTaskId = null) {
  const payload = dispatchResult?.result ?? dispatchResult ?? {}
  const dispatchId = payload.dispatchId ?? payload.dispatch?.id ?? payload.id ?? null
  const taskId = payload.taskId ?? payload.task?.id ?? fallbackTaskId ?? null
  const runId = payload.runId ?? payload.run?.id ?? null
  return { dispatchId, taskId, runId }
}

function main(argv) {
  const options = parseDispatchArgs(argv)
  const cachePaths = resolveFactoryCachePaths()

  if (options.help) {
    process.stdout.write([
      'Usage: node factory/scripts/dispatch-worker.mjs --preset <light|heavy|review|research|build> (--spec-file <path> | --spec <text> | --task <id>) [options]',
      '',
      '  --preset <name>       light | heavy | review | research | build',
      '  --agent <id>          dsh | codex | claude | devin | antigravity',
      '  --model <id>          Override default routed model.',
      '  --effort <level>      Override default routed effort (default: low where supported).',
      '  --scale <s|m|l>       Task scale (small | medium | large) for routing & metrics.',
      '  --worktree <mode>     current | new-child (auto-named when omitted).',
      '  --spec-file <path>    Preferred: pass task spec by file path (never inlined).',
      '  --keep-open           Opt-in; default omits --keep-open for Orca auto-release.',
      '  --no-balance          Skip automatic account load-balancing.',
      '  --dry-run --json      Inspect routing, account balance, and worker-start argv.'
    ].join('\n') + '\n')
    return 0
  }

  const resolvedGateSpecFile = options.gateSpecFile ? path.resolve(options.gateSpecFile) : null
  if (resolvedGateSpecFile && !fs.existsSync(resolvedGateSpecFile)) {
    throw new Error(`Gate spec file not found: ${resolvedGateSpecFile}`)
  }

  const gate = validateDispatchGate({
    role: options.role,
    preset: options.preset,
    task: options.task,
    specText: options.spec ?? options.gateSpec,
    specFile: options.specFile ? path.resolve(options.specFile) : resolvedGateSpecFile,
    specRef: options.specRef,
    ticketRef: options.ticketRef,
    acceptance: options.acceptance,
    goal: options.goal,
    deliverable: options.deliverable
  })

  const specInput = materializeSpecInput(options, cachePaths.specsDir)
  const effective = applyShellHint({ ...options, ...specInput }, cachePaths.specsDir)
  const orcaBin = resolveOrcaBin()
  const workerArgs = buildWorkerStartArgs(effective)
  const selectScript = path.resolve(import.meta.dirname, 'select-account.mjs')
  const balanceArgs = shouldBalanceAccount(effective)
    ? [
        selectScript,
        '--agent', effective.agent,
        ...(effective.agent === 'antigravity' ? ['--bucket', effective.bucket] : []),
        ...(effective.dryRun ? ['--dry-run'] : []),
        '--json'
      ]
    : null

  if (effective.dryRun) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      dryRun: true,
      trigger: effective.trigger,
      gate,
      routed: { agent: effective.agent, model: effective.model, effort: effective.effort },
      shellHint: effective.shellHint ?? null,
      shellKind: effective.shellKind ?? null,
      orcaBin,
      balanceArgs,
      workerArgs
    }, null, 2)}\n`)
    return 0
  }

  let balanceResult = null
  if (balanceArgs) {
    balanceResult = JSON.parse(execFileSync(process.execPath, balanceArgs, { encoding: 'utf8', windowsHide: true }))
  }

  const rawDispatch = execFileSync(orcaBin, workerArgs, { encoding: 'utf8', windowsHide: true })
  const dispatchResult = JSON.parse(rawDispatch)
  const payload = dispatchResult.result ?? dispatchResult
  if (dispatchResult.ok === false || payload.ok === false) throw new Error('Orca rejected worker start')

  const ids = extractDispatchIdentifiers(dispatchResult, effective.task)
  let metric = null
  let metricsError = null
  if (ids.dispatchId) {
    try {
      metric = recordDispatchMetric({
        dispatchId: ids.dispatchId,
        taskId: ids.taskId,
        scale: effective.scale,
        agent: effective.agent,
        model: effective.model,
        effort: effective.effort,
        role: effective.role,
        preset: effective.preset,
        reworkCount: effective.reworkCount,
        isMistake: effective.isMistake
      }, { metricsFile: effective.metricsFile })
    } catch (error) {
      metricsError = error?.message ?? String(error)
    }
  }

  appendDispatchLog(cachePaths.logFile, {
    event: 'dispatch_started',
    timestamp: new Date().toISOString(),
    trigger: effective.trigger,
    gate,
    agent: effective.agent,
    shell: effective.shellKind ?? null,
    model: effective.model,
    effort: effective.effort,
    worktree: effective.worktree,
    role: effective.role,
    preset: effective.preset,
    scale: metric?.scale ?? 'UNKNOWN',
    taskTitle: effective.taskTitle,
    taskId: ids.taskId,
    dispatchId: ids.dispatchId,
    runId: ids.runId,
    balanceResult
  })

  if (effective.json) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      trigger: effective.trigger,
      gate,
      metric,
      ...(metricsError ? { metricsWriteFailed: true, metricsError } : {}),
      balanceResult,
      dispatchResult
    }, null, 2)}\n`)
  } else {
    process.stdout.write(`${rawDispatch.trim()}\n`)
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`dispatch-worker: ${error?.message ?? String(error)}\n`)
    process.exitCode = 1
  }
}
