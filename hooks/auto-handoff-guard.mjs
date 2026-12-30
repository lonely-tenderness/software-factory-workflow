import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const METRIC_VERSION = 2
export const DEFAULT_AUTO_HANDOFF_BYTES = 8 * 1024 * 1024
export const DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_BYTES = 1536 * 1024
export const DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_LINES = 500

function statBytes(filePath) {
  if (!filePath) return 0
  try {
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

function sqliteFamilyBytes(filePath) {
  return statBytes(filePath) + statBytes(`${filePath}-wal`) + statBytes(`${filePath}-shm`)
}

const LINE_COUNT_CHUNK_BYTES = 64 * 1024

export function countLines(filePath) {
  if (!filePath) return 0
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(LINE_COUNT_CHUNK_BYTES)
    let count = 0
    let totalBytes = 0
    let lastByte = 0
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null)
      if (read <= 0) break
      totalBytes += read
      lastByte = buf[read - 1]
      for (let i = 0; i < read; i += 1) {
        if (buf[i] === 10) count += 1
      }
    }
    if (totalBytes === 0) return 0
    return lastByte === 10 ? count : count + 1
  } catch {
    return 0
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

export function resolveWarnBytes(env = process.env, client = 'claude') {
  if (client === 'antigravity') {
    const agRaw = Number(env.ORCA_AUTO_HANDOFF_ANTIGRAVITY_BYTES)
    if (Number.isFinite(agRaw) && agRaw > 0) return agRaw
  }
  const raw = Number(env.ORCA_AUTO_HANDOFF_BYTES)
  if (Number.isFinite(raw) && raw > 0) return raw
  return client === 'antigravity' ? DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_BYTES : DEFAULT_AUTO_HANDOFF_BYTES
}

export function resolveWarnLines(env = process.env, client = 'claude') {
  if (client !== 'antigravity') return 0
  const raw = Number(env.ORCA_AUTO_HANDOFF_ANTIGRAVITY_LINES)
  if (Number.isFinite(raw) && raw > 0) return raw
  return DEFAULT_ANTIGRAVITY_AUTO_HANDOFF_LINES
}

export function isSubagentOrWorker(payload, env = process.env) {
  const handle = String(env.ORCA_TERMINAL_HANDLE ?? '')
  return Boolean(
    handle.startsWith('structworker_') ||
    env.ORCA_DISPATCH_ID ||
    payload?.isSubagent === true
  )
}

export function isAntigravityPayload(payload) {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    (payload.hookEventName === 'PreInvocation' ||
      (typeof payload.conversationId === 'string' && payload.conversationId.length > 0))
  )
}

export function measureSession(payload, { needLines = false } = {}) {
  if (!payload || typeof payload !== 'object') return null

  if (isAntigravityPayload(payload)) {
    const conversationId = String(payload.conversationId ?? '').trim()
    const artifactDir = String(payload.artifactDirectoryPath ?? '').trim()
    if (!conversationId || !artifactDir) return null
    const sessionRoot = path.resolve(artifactDir, '..', '..')
    const fullLog = path.join(artifactDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    const compactLog = path.join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl')
    const dbPath = path.join(sessionRoot, 'conversations', `${conversationId}.db`)
    const fullBytes = statBytes(fullLog)
    const compactBytes = fullBytes > 0 ? 0 : statBytes(compactLog)
    // Exclude SQLite -wal/-shm because fresh Antigravity checkpoints inflate WAL past 16MB
    const bytes = fullBytes || compactBytes || statBytes(dbPath)
    const sourcePath = fullBytes > 0 ? fullLog : compactBytes > 0 ? compactLog : dbPath
    const hasLineSource = fullBytes > 0 || compactBytes > 0
    const lines = needLines && hasLineSource ? countLines(sourcePath) : 0
    return {
      client: 'antigravity',
      sessionKey: `antigravity:${conversationId}`,
      bytes,
      lines,
      hasLineSource,
      sourcePath,
      stateFile: path.join(artifactDir, 'scratch', '.auto-handoff-guard.json'),
      hookEventName: payload.hookEventName || 'PreInvocation'
    }
  }

  const transcriptPath = String(payload.transcript_path ?? payload.transcriptPath ?? '').trim()
  if (!transcriptPath) return null
  const normalized = transcriptPath.replaceAll('\\', '/').toLowerCase()
  const client = normalized.includes('/.codex/') || payload.agent === 'codex' ? 'codex' : 'claude'
  const sessionId = String(payload.session_id ?? payload.sessionId ?? transcriptPath)
  const isDb = /\.(?:db|sqlite|sqlite3)$/i.test(transcriptPath)
  const bytes = isDb ? sqliteFamilyBytes(transcriptPath) : statBytes(transcriptPath)
  return {
    client,
    sessionKey: `${client}:${sessionId}`,
    bytes,
    sourcePath: transcriptPath,
    stateFile: path.join(os.tmpdir(), 'orca-auto-handoff-guard.json'),
    hookEventName: String(payload.hook_event_name ?? payload.hookEventName ?? 'UserPromptSubmit')
  }
}

function readState(stateFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeStateAtomic(stateFile, data) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  const tmp = `${stateFile}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  try {
    fs.renameSync(tmp, stateFile)
  } finally {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp)
      } catch {}
    }
  }
}

export function evaluateAutoHandoff(payload, { env = process.env, warnBytes, warnLines, stateFile, lineCounter = countLines } = {}) {
  if (isSubagentOrWorker(payload, env)) {
    return { triggered: false, output: '{}' }
  }
  const info = measureSession(payload, { needLines: false })
  if (!info || info.bytes <= 0) {
    return { triggered: false, output: '{}' }
  }

  // Fast exit before any file-content line scan when hard limit (level 2) was already emitted.
  const resolvedStateFile = stateFile ?? info.stateFile
  const state = readState(resolvedStateFile)
  const prev = state[info.sessionKey]
  const prevLevel = prev?.metricVersion === METRIC_VERSION ? Number(prev.lastLevel ?? 0) : 0
  if (prevLevel >= 2) {
    return { triggered: false, output: '{}' }
  }

  const threshold = warnBytes ?? resolveWarnBytes(env, info.client)
  const lineThreshold = warnLines ?? resolveWarnLines(env, info.client)
  const byteLevel = info.bytes >= threshold * 2 ? 2 : info.bytes >= threshold ? 1 : 0

  let lines = 0
  if (lineThreshold > 0 && info.hasLineSource && byteLevel < 2 && info.bytes >= lineThreshold) {
    lines = lineCounter(info.sourcePath)
  }
  info.lines = lines

  const lineLevel =
    lineThreshold > 0 && lines > 0
      ? lines >= lineThreshold * 2
        ? 2
        : lines >= lineThreshold
          ? 1
          : 0
      : 0
  const level = Math.max(byteLevel, lineLevel)
  if (level === 0 || level <= prevLevel) {
    return { triggered: false, output: '{}' }
  }

  state[info.sessionKey] = {
    metricVersion: METRIC_VERSION,
    lastLevel: level,
    bytes: info.bytes,
    lines: info.lines ?? 0,
    updatedAt: new Date().toISOString()
  }
  try {
    writeStateAtomic(resolvedStateFile, state)
  } catch {}

  const mb = (info.bytes / (1024 * 1024)).toFixed(2)
  const thresholdMb = (threshold / (1024 * 1024)).toFixed(1)
  const severity = level === 2 ? '硬上限' : '软阈值'
  const lineSummary =
    lineThreshold > 0 && info.lines > 0
      ? ` / ${info.lines} 行（阈值 ${thresholdMb} MB 或 ${lineThreshold} 行，${severity}）`
      : `（阈值 ${thresholdMb} MB，${severity}）`
  const message =
    `[auto-handoff 触发] 当前 ${info.client} 会话已达 ${mb} MB${lineSummary}。` +
    '本轮收尾后直接运行 `node C:/Users/user/ai-rules/factory/scripts/handoff.mjs --create --launch --auto ' +
    '--title "<短标题>" --goal "<下阶段目标>" --files "<绝对路径>" --next-verify "<验证命令>" --json` ' +
    '自动生成交接单并聚焦拉起新会话，随后在本会话简短告知新会话已接棒并停止继续推进。'

  const output =
    info.client === 'antigravity'
      ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: message } }], terminationBehavior: '' })
      : JSON.stringify({
          hookSpecificOutput: {
            hookEventName: info.hookEventName,
            additionalContext: message
          }
        })

  return { triggered: true, level, client: info.client, bytes: info.bytes, lines: info.lines ?? 0, message, output }
}

function main() {
  let raw = ''
  try {
    raw = fs.readFileSync(0, 'utf8')
  } catch {
    process.stdout.write('{}\n')
    return 0
  }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    process.stdout.write('{}\n')
    return 0
  }
  try {
    const res = evaluateAutoHandoff(payload)
    process.stdout.write(`${res.output}\n`)
  } catch {
    process.stdout.write('{}\n')
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main()
}
