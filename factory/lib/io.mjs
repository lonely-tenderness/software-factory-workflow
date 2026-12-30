import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms)
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return fallback
  }
}

export function saveJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export const savePoolAtomic = saveJsonAtomic

export function withFileLock(file, operation, options = {}) {
  const timeoutMs = options.timeoutMs ?? 6000
  const staleMs = options.staleMs ?? 30000
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lock = `${file}.lock`
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        const stat = fs.statSync(lock)
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lock, { recursive: true, force: true })
        }
      } catch {
        // Ignore transient stat/cleanup races and still enforce deadline below.
      }
      if (Date.now() >= deadline) throw error
      sleepSyncMs(35 + Math.floor(Math.random() * 25))
    }
  }
  try {
    const doc = readJson(file, options.fallback ?? {})
    const save = () => {
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
        doc.updatedAt = new Date().toISOString()
      }
      saveJsonAtomic(file, doc)
    }
    return operation(doc, save)
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

export const withPoolLock = withFileLock

export function appendJsonl(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
}

export const WINDOWS_ORCA_BIN =
  'C:\\Users\\user\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'

export function resolveOrcaBin(env = process.env, platform = process.platform) {
  const fromEnv = env.ORCA_CLI_COMMAND
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim()
  return platform === 'win32' ? WINDOWS_ORCA_BIN : 'orca'
}

export function isoWeekId(date = new Date(), { local = false } = {}) {
  const value = date instanceof Date ? date : new Date(date)
  const d = local
    ? new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()))
    : new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

export function readTailUtf8(filePath, maxBytes = 65536) {
  if (!filePath || !fs.existsSync(filePath)) return ''
  const stat = fs.statSync(filePath)
  if (stat.size <= maxBytes) return fs.readFileSync(filePath, 'utf8')
  const fd = fs.openSync(filePath, 'r')
  try {
    const readStart = stat.size - maxBytes - 1
    const buf = Buffer.alloc(maxBytes + 1)
    fs.readSync(fd, buf, 0, buf.length, readStart)
    const startsAtLineBoundary = buf[0] === 0x0a
    const raw = buf.subarray(1).toString('utf8')
    if (startsAtLineBoundary) return raw
    const nl = raw.indexOf('\n')
    return nl >= 0 ? raw.slice(nl + 1) : raw
  } finally {
    fs.closeSync(fd)
  }
}
