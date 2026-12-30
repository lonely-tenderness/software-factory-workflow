#!/usr/bin/env node
// 本地多账号「最低占用动态均衡」切号脚本。
// 在派发新代理之前，读取 `orca account list --json` 的实时额度，
// 挑出最空闲的账号，并带排他文件锁执行 `orca account select`。

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveOrcaBin } from '../lib/io.mjs'
import { formatUnknownOptionError } from './cli-args.mjs'

const SELECT_ACCOUNT_OPTIONS = [
  '--agent', '--bucket', '--max-used', '--lock-file', '--no-prefer-plus', '--dry-run', '--json', '--help', '-h'
]

const DEFAULT_LOCK_FILE = path.join(os.tmpdir(), 'orca-factory-account-select.lock')
const SUPPORTED_AGENTS = new Set(['codex', 'antigravity'])
const SUPPORTED_BUCKETS = new Set(['gemini', '3p'])
const LOCK_POLL_INTERVAL_MS = 100
const MAX_ORCA_BUFFER_BYTES = 64 * 1024 * 1024

function normalizePercent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function readWindowPercent(window) {
  if (window === null || typeof window !== 'object') {
    return null
  }
  return normalizePercent(window.usedPercent)
}

function findBucket(rateLimits, bucketId) {
  const buckets = rateLimits?.buckets
  if (!Array.isArray(buckets)) {
    return undefined
  }
  return buckets.find((bucket) => bucket?.id === bucketId)
}

function planTypeFromLabel(label) {
  const text = normalizeString(label)
  if (text === null) {
    return null
  }
  if (/plus/i.test(text)) {
    return 'plus'
  }
  if (/free/i.test(text)) {
    return 'free'
  }
  if (/pro/i.test(text)) {
    return 'pro'
  }
  if (/team|business/i.test(text)) {
    return 'team'
  }
  return null
}

function extractCodexAccounts(result) {
  const codex = result?.codex ?? {}
  const accounts = Array.isArray(codex.accounts) ? codex.accounts : []
  const activeAccountId = normalizeString(codex.activeAccountId)
  const rateLimits = result?.rateLimits ?? {}
  const inactiveEntries = Array.isArray(rateLimits.inactiveCodexAccounts)
    ? rateLimits.inactiveCodexAccounts
    : []

  const inactiveByAccountId = new Map()
  for (const entry of inactiveEntries) {
    const accountId = normalizeString(entry?.accountId)
    if (accountId !== null) {
      inactiveByAccountId.set(accountId, entry.rateLimits ?? null)
    }
  }

  const candidates = []
  for (const account of accounts) {
    const id = normalizeString(account?.id)
    if (id === null) {
      continue
    }
    const isActive = activeAccountId !== null && id === activeAccountId
    const limits = isActive ? (rateLimits.codex ?? null) : (inactiveByAccountId.get(id) ?? null)
    const workspaceLabel = normalizeString(account.workspaceLabel)
    const planType = normalizeString(limits?.planType) ?? planTypeFromLabel(workspaceLabel)
    const sessionUsedPercent = readWindowPercent(limits?.session)
    const weeklyUsedPercent = readWindowPercent(limits?.weekly)

    candidates.push({
      id,
      email: normalizeString(account.email),
      agent: 'codex',
      planType,
      isPlus: planType === 'plus' || (workspaceLabel !== null && /plus/i.test(workspaceLabel)),
      active: isActive,
      status: normalizeString(limits?.status) ?? 'unknown',
      sessionUsedPercent,
      weeklyUsedPercent,
      usageKnown: limits !== null && (sessionUsedPercent !== null || weeklyUsedPercent !== null)
    })
  }
  return candidates
}

function extractAntigravityAccounts(result, bucket) {
  const entries = result?.rateLimits?.antigravityAccounts
  const list = Array.isArray(entries) ? entries : []
  const candidates = []

  for (const entry of list) {
    const id = normalizeString(entry?.accountId)
    if (id === null) {
      continue
    }
    const limits = entry.rateLimits ?? null
    const email = normalizeString(entry.email)
    const active = Boolean(entry.active)

    if (limits === null) {
      candidates.push({
        id,
        email,
        agent: 'antigravity',
        planType: null,
        isPlus: false,
        active,
        status: 'unknown',
        sessionUsedPercent: 0,
        weeklyUsedPercent: 0,
        usageKnown: false
      })
      continue
    }

    const sessionBucket = findBucket(limits, `${bucket}-5h`)
    const weeklyBucket = findBucket(limits, `${bucket}-weekly`)
    const sessionUsedPercent = readWindowPercent(sessionBucket) ?? readWindowPercent(limits.session)
    const weeklyUsedPercent = readWindowPercent(weeklyBucket) ?? readWindowPercent(limits.weekly)

    candidates.push({
      id,
      email,
      agent: 'antigravity',
      planType: normalizeString(limits.planType),
      isPlus: false,
      active,
      status: normalizeString(limits.status) ?? 'unknown',
      sessionUsedPercent,
      weeklyUsedPercent,
      usageKnown: true
    })
  }
  return candidates
}

/**
 * 把 `orca account list --json` 的输出规范化为候选账号数组。
 * payload 可以是完整的 CLI 输出（含 result 字段），也可以直接是 result 对象。
 */
export function extractAgentAccounts(payload, agent, { bucket = 'gemini' } = {}) {
  if (!SUPPORTED_AGENTS.has(agent)) {
    throw new Error(`Unsupported agent: ${String(agent)} (expected codex or antigravity)`)
  }
  if (!SUPPORTED_BUCKETS.has(bucket)) {
    throw new Error(`Unsupported bucket: ${String(bucket)} (expected gemini or 3p)`)
  }
  const result = payload?.result ?? payload ?? {}
  if (agent === 'codex') {
    return extractCodexAccounts(result)
  }
  return extractAntigravityAccounts(result, bucket)
}

function maxUsedPercentOf(candidate) {
  return Math.max(candidate.sessionUsedPercent ?? 0, candidate.weeklyUsedPercent ?? 0)
}

function compareCandidates(a, b) {
  const maxDiff = maxUsedPercentOf(a) - maxUsedPercentOf(b)
  if (maxDiff !== 0) {
    return maxDiff
  }
  const weeklyDiff = (a.weeklyUsedPercent ?? 0) - (b.weeklyUsedPercent ?? 0)
  if (weeklyDiff !== 0) {
    return weeklyDiff
  }
  const sessionDiff = (a.sessionUsedPercent ?? 0) - (b.sessionUsedPercent ?? 0)
  if (sessionDiff !== 0) {
    return sessionDiff
  }
  const knownDiff = (b.usageKnown === true ? 1 : 0) - (a.usageKnown === true ? 1 : 0)
  if (knownDiff !== 0) {
    return knownDiff
  }
  const aId = String(a.id)
  const bId = String(b.id)
  if (aId < bId) {
    return -1
  }
  if (aId > bId) {
    return 1
  }
  return 0
}

/**
 * 在候选账号里挑出最空闲的一个。
 * 越空闲越优先；同占用时已确认 0% 的账号优先；最后按 id 字典序保证确定性。
 */
export function pickBestAccount(candidates, { maxUsedPercent = 85, preferPlus = true } = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const eligible = list.filter(
    (candidate) =>
      candidate !== null &&
      typeof candidate === 'object' &&
      candidate.status !== 'unavailable' &&
      (candidate.sessionUsedPercent ?? 0) < maxUsedPercent &&
      (candidate.weeklyUsedPercent ?? 0) < maxUsedPercent
  )

  const plusPool = preferPlus ? eligible.filter((candidate) => candidate.isPlus === true) : []
  const pool = plusPool.length > 0 ? plusPool : eligible

  if (pool.length === 0) {
    return { ok: false, error: 'no_eligible_account', candidates: list }
  }

  const sorted = [...pool].sort(compareCandidates)
  const selected = sorted[0]
  return { ok: true, selected, alreadyActive: Boolean(selected.active), candidates: list }
}

function splitFlag(arg) {
  const text = String(arg)
  const eqIndex = text.indexOf('=')
  if (eqIndex === -1) {
    return { flag: text, inlineValue: null }
  }
  return { flag: text.slice(0, eqIndex), inlineValue: text.slice(eqIndex + 1) }
}

function parseMaxUsedPercent(raw) {
  const value = Number(raw)
  if (raw === '' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(
      `Invalid --max-used value: ${String(raw)} (expected a number between 0 and 100)`
    )
  }
  return value
}

/**
 * 解析命令行参数。遇到未知参数或非法数值时抛出 Error。
 */
export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : []
  const options = {
    agent: null,
    bucket: 'gemini',
    maxUsedPercent: 85,
    preferPlus: true,
    dryRun: false,
    json: false,
    lockFile: DEFAULT_LOCK_FILE,
    help: false
  }

  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index]
    const { flag, inlineValue } = splitFlag(raw)

    const takeValue = () => {
      if (inlineValue !== null) {
        return inlineValue
      }
      const next = args[index + 1]
      const nextText = next === undefined ? '' : String(next)
      if (next === undefined || (nextText.startsWith('-') && !/^-\d/.test(nextText))) {
        throw new Error(`Missing value for ${flag}`)
      }
      index += 1
      return next
    }

    switch (flag) {
      case '--agent': {
        const value = takeValue()
        if (!SUPPORTED_AGENTS.has(value)) {
          throw new Error(`Invalid --agent value: ${String(value)} (expected codex or antigravity)`)
        }
        options.agent = value
        break
      }
      case '--bucket': {
        const value = takeValue()
        if (!SUPPORTED_BUCKETS.has(value)) {
          throw new Error(`Invalid --bucket value: ${String(value)} (expected gemini or 3p)`)
        }
        options.bucket = value
        break
      }
      case '--max-used': {
        options.maxUsedPercent = parseMaxUsedPercent(takeValue())
        break
      }
      case '--lock-file': {
        const value = takeValue()
        if (typeof value !== 'string' || value.trim() === '') {
          throw new Error(`Invalid --lock-file value: ${String(value)}`)
        }
        options.lockFile = value
        break
      }
      case '--no-prefer-plus':
        options.preferPlus = false
        break
      case '--dry-run':
        options.dryRun = true
        break
      case '--json':
        options.json = true
        break
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        throw new Error(formatUnknownOptionError(raw, SELECT_ACCOUNT_OPTIONS, 'argument'))
    }
  }

  return options
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 用 `fs.openSync(lockPath, 'wx')` 抢占排他锁，执行 fn，结束后释放锁。
 * 锁文件超过 staleMs 未更新时视为陈旧锁，安全移除后重试。
 */
export async function withFileLock(lockPath, fn, { timeoutMs = 15000, staleMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let handle = null

  for (;;) {
    try {
      handle = fs.openSync(lockPath, 'wx')
      fs.writeSync(handle, `${process.pid}\n${Date.now()}\n`)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error
      }
      let mtimeMs = Date.now()
      try {
        mtimeMs = fs.statSync(lockPath).mtimeMs
      } catch {
        // 锁文件在读取前已被别的进程释放，下一轮直接重试。
        if (Date.now() >= deadline) {
          throw new Error(`Timed out after ${timeoutMs}ms waiting for lock file ${lockPath}`)
        }
        continue
      }
      if (Date.now() - mtimeMs > staleMs) {
        try {
          fs.unlinkSync(lockPath)
        } catch {
          // 别的进程已经先一步回收了陈旧锁。
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for lock file ${lockPath}`)
      }
      await sleep(LOCK_POLL_INTERVAL_MS)
    }
  }

  try {
    return await fn()
  } finally {
    try {
      fs.closeSync(handle)
    } catch {
      // 句柄已经关闭。
    }
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // 锁文件已经不存在。
    }
  }
}

function runOrcaJson(orcaBin, args) {
  let stdout
  try {
    stdout = execFileSync(orcaBin, args, {
      encoding: 'utf8',
      maxBuffer: MAX_ORCA_BUFFER_BYTES,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
    const detail = stderr === '' ? (error?.message ?? 'unknown error') : stderr
    throw new Error(`Failed to run \`${orcaBin} ${args.join(' ')}\`: ${detail}`)
  }
  const text = stdout.replace(/^﻿/, '')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(
      `Failed to parse JSON from \`${orcaBin} ${args.join(' ')}\`: ${error?.message ?? 'unknown error'}`
    )
  }
}

function formatPercent(value) {
  return value === null || value === undefined ? 'unknown' : `${value}%`
}

function usageText() {
  return [
    'Usage: node factory/scripts/select-account.mjs --agent <codex|antigravity> [options]',
    '',
    'Options:',
    '  --agent <codex|antigravity>  Which agent account pool to balance.',
    '  --bucket <gemini|3p>         Antigravity quota bucket (default: gemini).',
    '  --max-used <0-100>           Reject accounts at or above this used percent (default: 85).',
    '  --no-prefer-plus             Do not prefer Plus accounts over Free accounts.',
    '  --dry-run                    Pick an account but do not switch.',
    '  --json                       Print machine-readable JSON.',
    `  --lock-file <path>           Lock file path (default: ${DEFAULT_LOCK_FILE}).`,
    '  --help, -h                   Show this help.'
  ].join('\n')
}

async function main(argv) {
  const options = parseCliArgs(argv)
  if (options.help) {
    process.stdout.write(`${usageText()}\n`)
    return 0
  }
  if (options.agent === null) {
    throw new Error('Missing required --agent <codex|antigravity>')
  }

  const orcaBin = resolveOrcaBin()
  return await withFileLock(options.lockFile, async () => {
    const payload = runOrcaJson(orcaBin, ['account', 'list', '--json'])
    const candidates = extractAgentAccounts(payload, options.agent, { bucket: options.bucket })
    const result = pickBestAccount(candidates, {
      maxUsedPercent: options.maxUsedPercent,
      preferPlus: options.preferPlus
    })

    if (!result.ok) {
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: false, error: result.error, agent: options.agent, bucket: options.bucket, candidates: result.candidates }, null, 2)}\n`
        )
      } else {
        process.stderr.write(
          `select-account: no eligible ${options.agent} account (max used ${options.maxUsedPercent}%, ${result.candidates.length} candidates checked)\n`
        )
      }
      return 1
    }

    const selected = result.selected
    let switched = false
    if (!options.dryRun && !result.alreadyActive) {
      runOrcaJson(orcaBin, [
        'account',
        'select',
        '--agent',
        options.agent,
        '--account',
        selected.id,
        '--json'
      ])
      switched = true
    }

    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            agent: options.agent,
            bucket: options.bucket,
            dryRun: options.dryRun,
            switched,
            alreadyActive: result.alreadyActive,
            selected,
            candidates: result.candidates
          },
          null,
          2
        )}\n`
      )
    } else {
      const action = switched
        ? 'switched to'
        : result.alreadyActive
          ? 'already on'
          : 'would switch to (dry run)'
      const bucketSuffix = options.agent === 'antigravity' ? `/${options.bucket}` : ''
      const lines = [
        `select-account: ${action} ${selected.email ?? selected.id} [${options.agent}${bucketSuffix}]`,
        `  id: ${selected.id}`,
        `  plan: ${selected.planType ?? 'unknown'}`,
        `  session used: ${formatPercent(selected.sessionUsedPercent)}, weekly used: ${formatPercent(selected.weeklyUsedPercent)}`,
        `  candidates: ${result.candidates.length}`
      ]
      process.stdout.write(`${lines.join('\n')}\n`)
    }
    return 0
  })
}

const isMain = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
  : false
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`select-account: ${error?.message ?? String(error)}\n`)
      process.exitCode = 1
    }
  )
}
