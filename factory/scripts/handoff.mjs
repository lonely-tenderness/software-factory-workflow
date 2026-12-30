#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sanitizeSecrets } from '../lib/redact.mjs'
import { formatUnknownOptionError } from './cli-args.mjs'
export { sanitizeSecrets }
import { readJson } from '../lib/io.mjs'
import { resolveOrcaBin } from './dispatch-worker.mjs'
import { defaultTaskMetricsFile } from './factory-metrics.mjs'

const HANDOFF_OPTIONS = [
  '--create', '--list', '--latest', '--prompt', '--launch', '--auto',
  '--dir', '--title', '--goal', '--decision', '--decisions', '--done', '--file', '--files', '--next-verify', '--limit',
  '--agent', '--worktree', '--model', '--effort', '--surface', '--focus', '--no-focus',
  '--pool-file', '--allow-busy', '--strict-busy', '--dry-run', '--json', '--help', '-h'
]
const LAUNCH_AGENTS = new Set(['antigravity', 'claude', 'codex', 'dsh', 'devin'])
const LAUNCH_SURFACES = new Set(['chat', 'terminal'])

export function detectCurrentAgent(env = process.env) {
  const explicit = String(env.ORCA_AGENT ?? '').trim().toLowerCase()
  if (LAUNCH_AGENTS.has(explicit)) return explicit
  if (env.ANTIGRAVITY_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.GEMINI_CLI) return 'antigravity'
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude'
  if (env.CODEX_CI || env.CODEX_THREAD_ID || env.CODEX_HOME) return 'codex'
  return 'antigravity'
}

export function findBusyWorkers(metricsOrPoolFile = defaultTaskMetricsFile) {
  try {
    const doc = readJson(metricsOrPoolFile, {})
    if (Array.isArray(doc?.sessions)) {
      return doc.sessions
        .filter(s => s?.status === 'busy')
        .map(s => ({ terminal: s.terminal, dispatchId: s.dispatchId, agent: s.agent, role: s.role }))
    }
    const tasks = Array.isArray(doc?.tasks) ? doc.tasks : []
    return tasks
      .filter(t => t?.outcome === 'running')
      .map(t => ({ dispatchId: t.dispatchId, agent: t.agent, role: t.role }))
  } catch {
    return []
  }
}

export function defaultHandoffDir(home = os.homedir()) {
  return path.join(home, 'ai-rules', 'factory', '.runtime', 'handoffs')
}

export function slugifyTitle(title) {
  const cleaned = String(title ?? '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
  return cleaned || 'handoff'
}

export function normalizeLines(value) {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean)
  return String(value ?? '')
    .split(/\r?\n|;/)
    .map(v => v.trim())
    .filter(Boolean)
}

export function renderHandoffMarkdown(input) {
  const now = input.createdAt || new Date().toISOString()
  const title = String(input.title || '阶段交接').trim()
  const goal = String(input.goal || '').trim()
  const decisions = normalizeLines(input.decisions)
  const files = normalizeLines(input.files)
  const done = normalizeLines(input.done)
  const nextVerify = normalizeLines(input.nextVerify)

  if (!goal) throw new Error('goal is required')
  if (files.length === 0) throw new Error('at least one absolute file path is required')
  if (nextVerify.length === 0) throw new Error('nextVerify command or step is required')

  const lines = [
    `# 阶段交接：${title}`,
    '',
    `- 生成时间：${now}`,
    '',
    '## 1. 目标',
    goal,
    '',
    '## 2. 精确绝对路径',
    ...files.map(f => `- ${f}`),
    '',
    '## 3. 已完成工作与已核实决定',
    ...(done.length > 0 ? done.map(d => `- [已完成] ${d}`) : []),
    ...(decisions.length > 0 ? decisions.map(d => `- [已核实决定] ${d}`) : ['- 无额外决定。']),
    '',
    '## 4. 下一步与验证命令',
    ...nextVerify.map(v => `- ${v}`),
    ''
  ]
  const raw = lines.join('\n')
  return sanitizeSecrets(raw)
}

export function createHandoff(input, options = {}) {
  const dir = options.dir || defaultHandoffDir(options.home)
  fs.mkdirSync(dir, { recursive: true })
  const datePrefix = (input.createdAt || new Date().toISOString()).slice(0, 10)
  const slug = slugifyTitle(input.title)
  let fileName = `${datePrefix}-${slug}.md`
  let filePath = path.join(dir, fileName)
  let seq = 2
  while (fs.existsSync(filePath)) {
    fileName = `${datePrefix}-${slug}-${seq}.md`
    filePath = path.join(dir, fileName)
    seq += 1
  }
  const { text, redacted } = renderHandoffMarkdown(input)
  fs.writeFileSync(filePath, text, 'utf8')
  return { ok: true, filePath, fileName, redactedSecrets: redacted, content: text }
}

export function listHandoffs(options = {}) {
  const dir = options.dir || defaultHandoffDir(options.home)
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 10
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter(name => name.endsWith('.md'))
    .map(name => {
      const full = path.join(dir, name)
      const stat = fs.statSync(full)
      const firstLine = fs.readFileSync(full, 'utf8').split(/\r?\n/, 1)[0] || name
      return {
        fileName: name,
        filePath: full,
        title: firstLine.replace(/^#\s*/, ''),
        mtimeMs: stat.mtimeMs,
        size: stat.size
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
}

export function buildContinuationPrompt(filePath) {
  const resolved = path.resolve(filePath)
  if (!fs.existsSync(resolved)) throw new Error(`handoff file not found: ${resolved}`)
  const content = sanitizeSecrets(fs.readFileSync(resolved, 'utf8').trim()).text
  return [
    `请接手以下阶段交接单（来源：${resolved}），先核对精确路径与现状，再按「下一步与验证命令」推进并贴实测输出：`,
    '',
    content
  ].join('\n')
}

export function buildLaunchArgs({
  agent = 'antigravity',
  prompt,
  worktree,
  model,
  effort,
  surface,
  focus = false
} = {}) {
  const normalizedAgent = String(agent || 'antigravity').trim()
  if (!LAUNCH_AGENTS.has(normalizedAgent)) {
    throw new Error(`Unsupported --agent '${normalizedAgent}'. Supported: ${[...LAUNCH_AGENTS].join(', ')}`)
  }
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required for launch')
  if (effort && !model) throw new Error('--effort requires --model')
  if (surface && !LAUNCH_SURFACES.has(surface)) {
    throw new Error(`Unsupported --surface '${surface}'. Supported: chat, terminal`)
  }
  const args = ['agent', 'launch', '--agent', normalizedAgent, '--prompt', String(prompt)]
  if (worktree) args.push('--worktree', String(worktree))
  if (model) args.push('--model', String(model))
  if (effort) args.push('--effort', String(effort))
  if (surface) args.push('--surface', String(surface))
  if (focus) args.push('--focus')
  args.push('--json')
  return args
}

export function launchHandoffSession({
  filePath,
  dir,
  home,
  agent,
  worktree,
  model,
  effort,
  surface,
  focus = false,
  auto = false,
  noFocus = false,
  poolFile = defaultTaskMetricsFile,
  allowBusy = true,
  strictBusy = false,
  cwd = process.cwd(),
  env = process.env,
  dryRun = false,
  orcaBin = resolveOrcaBin(env),
  runExec = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', windowsHide: true })
} = {}) {
  const target = filePath || listHandoffs({ dir, home, limit: 1 })[0]?.filePath
  if (!target) throw new Error('no handoff file found')
  const resolvedAgent = agent || (auto ? detectCurrentAgent(env) : 'antigravity')
  const resolvedWorktree = worktree || (auto ? `path:${path.resolve(cwd).replaceAll('\\', '/')}` : undefined)
  const resolvedFocus = noFocus ? false : Boolean(focus || auto)
  const busyWorkers = findBusyWorkers(poolFile)
  if (!dryRun && strictBusy && !allowBusy && busyWorkers.length > 0) {
    const ids = busyWorkers.map(w => w.dispatchId || w.terminal).join(', ')
    throw new Error(
      `Active busy worker(s) detected (${ids}). Run settle-dispatch.mjs first or pass --allow-busy to launch anyway.`
    )
  }
  const resolved = path.resolve(target)
  const prompt = buildContinuationPrompt(resolved)
  const launchArgs = buildLaunchArgs({
    agent: resolvedAgent,
    prompt,
    worktree: resolvedWorktree,
    model,
    effort,
    surface,
    focus: resolvedFocus
  })
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      auto: Boolean(auto),
      filePath: resolved,
      agent: resolvedAgent,
      worktree: resolvedWorktree ?? null,
      focus: resolvedFocus,
      busyWorkers,
      orcaBin,
      args: launchArgs,
      prompt
    }
  }
  const raw = String(runExec(orcaBin, launchArgs) ?? '').trim()
  let launchResult
  try {
    launchResult = raw ? JSON.parse(raw) : { ok: true }
  } catch {
    launchResult = { raw }
  }
  if (launchResult?.ok === false) {
    throw new Error(launchResult.error?.message || launchResult.error || 'orca agent launch failed')
  }
  return {
    ok: true,
    auto: Boolean(auto),
    filePath: resolved,
    agent: resolvedAgent,
    worktree: resolvedWorktree ?? null,
    focus: resolvedFocus,
    orcaBin,
    launchResult
  }
}

function parseArgs(argv) {
  const out = {
    decisions: [],
    files: [],
    done: [],
    nextVerify: [],
    launch: false,
    auto: false,
    focus: false,
    noFocus: false,
    allowBusy: true,
    strictBusy: false,
    dryRun: false
  }
  const take = (flag, i) => {
    const val = argv[i + 1]
    if (val === undefined) throw new Error(`Missing value for ${flag}`)
    return val
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--json') out.json = true
    else if (a === '--list') out.mode = 'list'
    else if (a === '--latest') out.mode = 'latest'
    else if (a === '--prompt') {
      out.mode = 'prompt'
      if (argv[i + 1] && !String(argv[i + 1]).startsWith('-')) out.file = argv[++i]
    } else if (a === '--launch') {
      out.launch = true
      if (!out.mode) out.mode = 'launch'
      if (argv[i + 1] && !String(argv[i + 1]).startsWith('-')) out.file = argv[++i]
    } else if (a === '--auto') {
      out.auto = true
      out.launch = true
      if (!out.mode) out.mode = 'launch'
    } else if (a === '--create') out.mode = 'create'
    else if (a === '--dir') { out.dir = take(a, i); i += 1 }
    else if (a === '--title') { out.title = take(a, i); i += 1 }
    else if (a === '--goal') { out.goal = take(a, i); i += 1 }
    else if (a === '--decision') { out.decisions.push(take(a, i)); i += 1 }
    else if (a === '--decisions') { out.decisions.push(...normalizeLines(take(a, i))); i += 1 }
    else if (a === '--done') { out.done.push(...normalizeLines(take(a, i))); i += 1 }
    else if (a === '--file') { out.files.push(take(a, i)); i += 1 }
    else if (a === '--files') { out.files.push(...normalizeLines(take(a, i))); i += 1 }
    else if (a === '--next-verify') { out.nextVerify.push(...normalizeLines(take(a, i))); i += 1 }
    else if (a === '--limit') { out.limit = Number(take(a, i)); i += 1 }
    else if (a === '--agent') { out.agent = take(a, i); i += 1 }
    else if (a === '--worktree') { out.worktree = take(a, i); i += 1 }
    else if (a === '--model') { out.model = take(a, i); i += 1 }
    else if (a === '--effort') { out.effort = take(a, i); i += 1 }
    else if (a === '--surface') { out.surface = take(a, i); i += 1 }
    else if (a === '--focus') out.focus = true
    else if (a === '--no-focus') out.noFocus = true
    else if (a === '--pool-file') { out.poolFile = path.resolve(take(a, i)); i += 1 }
    else if (a === '--allow-busy') { out.allowBusy = true; out.strictBusy = false }
    else if (a === '--strict-busy') { out.strictBusy = true; out.allowBusy = false }
    else if (a === '--dry-run') out.dryRun = true
    else throw new Error(formatUnknownOptionError(a, HANDOFF_OPTIONS))
  }
  return out
}

function printHelp() {
  console.log(`Usage: node factory/scripts/handoff.mjs [--create|--list|--latest|--prompt [file]|--launch [file]] [options]

  --create                 Write a 4-section handoff markdown into .runtime/handoffs/ (secret-filtered).
    --title <text>         Short handoff title.
    --goal <text>          Task goal (required).
    --files <paths>        Absolute paths separated by ';' or newline (required).
    --done <items>         Completed work items.
    --decisions <items>    Verified decisions.
    --next-verify <items>  Next steps and verification commands (required).
  --launch [file]          Open a fresh Orca session loaded with the specified (or latest) handoff; can combine with --create.
    --auto                 Auto-detect current agent and workspace path, focus new session, and guard against unsettled busy workers.
    --agent <id>           Target agent: antigravity (default), claude, codex, dsh, devin.
    --worktree <selector>  Optional Orca worktree selector.
    --model <id>           Optional model id.
    --effort <level>       Optional effort level (requires --model).
    --surface <mode>       Optional chat|terminal surface.
    --focus / --no-focus   Focus (or keep background) the newly launched session in Orca.
    --pool-file <path>     Override worker-pool.json path for busy-worker check.
    --allow-busy           Proceed with launch even if busy workers exist in the pool.
    --dry-run              Preview launch command and continuation prompt without starting a session.
  --list [--limit N]       List recent handoffs.
  --latest                 Read latest handoff metadata and content.
  --prompt [file]          Build a fresh-session continuation prompt from a handoff file (or latest).
  --dir <path>             Override handoffs directory.
  --json                   Output JSON.`)
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.mode) {
    printHelp()
    return
  }
  let result
  if (args.mode === 'create') {
    result = createHandoff(args, { dir: args.dir })
    if (args.launch) {
      const launched = launchHandoffSession({
        filePath: result.filePath,
        dir: args.dir,
        agent: args.agent,
        worktree: args.worktree,
        model: args.model,
        effort: args.effort,
        surface: args.surface,
        focus: args.focus,
        auto: args.auto,
        noFocus: args.noFocus,
        poolFile: args.poolFile,
        allowBusy: args.allowBusy,
        strictBusy: args.strictBusy,
        dryRun: args.dryRun
      })
      result = { ...result, launch: launched }
    }
  } else if (args.mode === 'launch') {
    result = launchHandoffSession({
      filePath: args.file,
      dir: args.dir,
      agent: args.agent,
      worktree: args.worktree,
      model: args.model,
      effort: args.effort,
      surface: args.surface,
      focus: args.focus,
      auto: args.auto,
      noFocus: args.noFocus,
      poolFile: args.poolFile,
      allowBusy: args.allowBusy,
      strictBusy: args.strictBusy,
      dryRun: args.dryRun
    })
  } else if (args.mode === 'list') {
    result = { ok: true, handoffs: listHandoffs({ dir: args.dir, limit: args.limit }) }
  } else if (args.mode === 'latest') {
    const items = listHandoffs({ dir: args.dir, limit: 1 })
    if (items.length === 0) result = { ok: true, latest: null }
    else result = { ok: true, latest: { ...items[0], content: fs.readFileSync(items[0].filePath, 'utf8') } }
  } else if (args.mode === 'prompt') {
    const target = args.file || listHandoffs({ dir: args.dir, limit: 1 })[0]?.filePath
    if (!target) throw new Error('no handoff file found')
    result = { ok: true, filePath: path.resolve(target), prompt: buildContinuationPrompt(target) }
  }
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else if (result.launch) console.log(`Created handoff and launched ${result.launch.agent}: ${result.filePath}`)
  else if (args.mode === 'launch') console.log(`${result.dryRun ? 'Dry-run launch' : 'Launched'} ${result.agent}: ${result.filePath}`)
  else if (result.prompt) console.log(result.prompt)
  else if (result.filePath) console.log(`Created handoff: ${result.filePath}`)
  else console.log(JSON.stringify(result, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }))
    process.exit(1)
  }
}
