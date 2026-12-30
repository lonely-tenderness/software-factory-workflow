import os from 'node:os'
import path from 'node:path'

const PRIVATE_PATH_PATTERNS = [
  /[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][^"'`<>|\r\n,;]+/i,
  /[A-Za-z]:[\\/][^\s"'`<>|]+/,
  /\/(?:Users|home)\/[^"'`<>|\r\n,;]+/,
  /\\\\[^"'`<>|\r\n,;]+/
]

const METRIC_SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{8,}/,
  /gh[pousr]_[A-Za-z0-9]{10,}/,
  /AIza[A-Za-z0-9_-]{10,}/,
  /Bearer\s+[A-Za-z0-9._-]{8,}/i,
  /["']?(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"}\]]+)/i
]

const HANDOFF_SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /glpat-[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /(?:redis|postgres|postgresql|mysql|mongodb(?:\+srv)?|amqp):\/\/[^/\s:@]*:[^@\s]+@/gi,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
  /["']?[A-Za-z0-9_-]*(?:api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password)["']?\s*[:=]\s*["'](?![\s$%<]*[\]}'"\r\n])[A-Za-z0-9._+/=-]{12,}["']/gi,
  /(?:api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password)\s*[:=]\s*(?!\$\{|\$[A-Z_]|%[A-Z_]|<REDACTED)[A-Za-z0-9._+/=-]{16,}/gi
]

const EXTRA_PATH_PATTERNS = [
  /(?<=["'`])[A-Za-z]:[\\/][^"'`<>|\r\n]+(?=["'`])/g,
  /(?<=["'`])\/(?:Users|home|root|srv|etc|var|opt|tmp|mnt|private|Volumes|proc|sys|run)\/[^"'`<>|\r\n]+(?=["'`])/g,
  /[A-Za-z]:[\\/](?:[^"'`<>|\r\n,;\\/:]+[\\/])+(?:[^"'`<>|\r\n,;\\/:]+?(?:\.[A-Za-z0-9]{1,10})+\b|[^\s"'`<>|\r\n,;]+)/g,
  /(?<![A-Za-z0-9_~.:-])\/(?:Users|home|root|srv|etc|var|opt|tmp|mnt|private|Volumes|proc|sys|run)(?:\/[^"'`<>|\r\n,;\/:]+)*\/(?:[^"'`<>|\r\n,;\/:]+?(?:\.[A-Za-z0-9]{1,10})+\b|[^\s"'`<>|\r\n,;]+)/g
]

const EXTRA_SECRET_PATTERNS = [
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g
]

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const HEX_TOKEN_PATTERN = /\b[0-9a-f]{32,}\b/gi
const ESCAPED_REGEX = /[.*+?^${}()|[\]\\]/g

function toGlobal(pattern) {
  return new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g')
}

export function detectUsername(home = os.homedir()) {
  try {
    const u = os.userInfo().username
    if (typeof u === 'string' && u.trim().length >= 3) return u.trim()
  } catch {
    // Ignore restricted userInfo environments.
  }
  const base = path.basename(String(home || ''))
  return base.length >= 3 ? base : ''
}

function usernameRegex(username) {
  if (!username || username.length < 3) return null
  return new RegExp(username.replace(ESCAPED_REGEX, '\\$&'), 'gi')
}

export function sanitizeMetricText(value) {
  if (typeof value !== 'string') return value
  let out = value
  for (const pattern of PRIVATE_PATH_PATTERNS) out = out.replace(toGlobal(pattern), '<REDACTED_PATH>')
  for (const pattern of METRIC_SECRET_PATTERNS) out = out.replace(toGlobal(pattern), '<REDACTED_SECRET>')
  return out
}

export function sanitizeMetricObject(value) {
  if (typeof value === 'string') return sanitizeMetricText(value)
  if (Array.isArray(value)) return value.map(sanitizeMetricObject)
  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [sanitizeMetricText(key), sanitizeMetricObject(item)])
    )
  }
  return value
}

export function hasPrivateData(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    return false
  }
  if (typeof text !== 'string') return false
  return [...PRIVATE_PATH_PATTERNS, ...METRIC_SECRET_PATTERNS].some((pattern) => pattern.test(text))
}

export function sanitizeSecrets(text) {
  let out = String(text ?? '')
  let redacted = 0
  for (const re of HANDOFF_SECRET_PATTERNS) {
    out = out.replace(toGlobal(re), () => {
      redacted += 1
      return '[REDACTED_SECRET]'
    })
  }
  return { text: out, redacted }
}

export function containsPlaintextSecret(text) {
  if (typeof text !== 'string' || !text) return false
  return sanitizeSecrets(text).redacted > 0
}

export function redactStrictText(value, { username = detectUsername() } = {}) {
  if (typeof value !== 'string') return value
  let out = value
  for (const re of EXTRA_PATH_PATTERNS) {
    out = out.replace(toGlobal(re), '<REDACTED_PATH>')
  }
  for (const re of EXTRA_SECRET_PATTERNS) {
    out = out.replace(toGlobal(re), '<REDACTED_SECRET>')
  }
  out = sanitizeMetricText(out)
  out = out.replace(EMAIL_PATTERN, '<REDACTED_EMAIL>')
  out = out.replace(HEX_TOKEN_PATTERN, '<REDACTED_TOKEN>')
  const uRe = usernameRegex(username)
  if (uRe) out = out.replace(uRe, '<REDACTED_USER>')
  return out
}

export function redactStrictObject(value, opts = {}) {
  if (typeof value === 'string') return redactStrictText(value, opts)
  if (Array.isArray(value)) return value.map((item) => redactStrictObject(item, opts))
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [redactStrictText(k, opts), redactStrictObject(v, opts)])
    )
  }
  return value
}

export function findPrivateLeaks(text, { username = detectUsername() } = {}) {
  if (typeof text !== 'string' || !text) return []
  const hits = []
  if (
    hasPrivateData(text) ||
    EXTRA_PATH_PATTERNS.some((re) => new RegExp(re.source, re.flags.replace('g', '')).test(text)) ||
    EXTRA_SECRET_PATTERNS.some((re) => new RegExp(re.source, re.flags.replace('g', '')).test(text))
  ) {
    hits.push('path_or_secret')
  }
  if (new RegExp(EMAIL_PATTERN.source).test(text)) hits.push('email')
  if (new RegExp(HEX_TOKEN_PATTERN.source, 'i').test(text)) hits.push('hex_token')
  const uRe = usernameRegex(username)
  if (uRe && uRe.test(text)) hits.push('username')
  return hits
}
