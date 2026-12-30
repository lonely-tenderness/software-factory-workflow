#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isoWeekId, readTailUtf8 } from '../lib/io.mjs'
import { sanitizeSecrets } from '../lib/redact.mjs'
import { formatUnknownOptionError } from './cli-args.mjs'

export function isoWeekLabel(date = new Date()) {
  return isoWeekId(date, { local: true })
}

const RETRO_OPTIONS = ['--days', '--dry-run', '--out-dir', '--week', '--json', '--help', '-h']

const ERROR_LINE_RE = /(?:AssertionError|TypeError|ReferenceError|SyntaxError|EPERM|ENOENT|ERR_[A-Z0-9_]+|Command exited with code [1-9]\d*|Blocked:(?!\s*<reason>)[^\r\n"]{0,80}|Unknown (?:argument|option)[^\r\n"]{0,60}|REQUEST_CHANGES[^\r\n"]{0,80})/g
const CORRECTION_RE = /(?:不对|错了|不要|别再|禁止|以后不要|重新做|太啰嗦|为什么做成这样|不要给我)/

function extractUserText(line) {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return null
  try {
    const obj = JSON.parse(trimmed)
    const role = obj.role || obj.type || obj.payload?.role || obj.payload?.type || ''
    if (!/^(?:user|human|user_message)$/i.test(String(role))) return null
    const candidate =
      obj.text ||
      obj.message?.content ||
      obj.payload?.message ||
      obj.payload?.text ||
      obj.payload?.content ||
      ''
    let text = ''
    if (typeof candidate === 'string') text = candidate
    else if (Array.isArray(candidate)) {
      text = candidate
        .map(part => (typeof part === 'string' ? part : part?.text || ''))
        .filter(Boolean)
        .join(' ')
    }
    if (
      !text ||
      text.includes('<system-reminder>') ||
      text.includes('AGENTS.md') ||
      text.includes('You are working inside Orca') ||
      text.includes('──── From:') ||
      text.includes('[Agent mail.')
    ) {
      return null
    }
    return text
  } catch {
    return null
  }
}

function walkRecentFiles(rootDir, cutoffMs, maxFiles = 60, out = []) {
  if (!rootDir || !fs.existsSync(rootDir) || out.length >= maxFiles) return out
  let entries
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    if (out.length >= maxFiles) break
    const full = path.join(rootDir, ent.name)
    if (ent.isDirectory()) {
      walkRecentFiles(full, cutoffMs, maxFiles, out)
    } else if (ent.isFile() && /\.(?:jsonl|json|log|md)$/i.test(ent.name)) {
      try {
        const stat = fs.statSync(full)
        if (stat.mtimeMs >= cutoffMs) out.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size })
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return out
}

export function scanRecentSessions(options = {}) {
  const home = options.home || os.homedir()
  const nowMs = options.nowMs || Date.now()
  const days = Number(options.days) > 0 ? Number(options.days) : 7
  const maxFilesPerSource = Number(options.maxFilesPerSource) > 0 ? Number(options.maxFilesPerSource) : 40
  const cutoffMs = nowMs - days * 86400 * 1000

  const sources = [
    { name: 'codex', dir: options.codexDir || path.join(home, '.codex', 'sessions') },
    { name: 'claude', dir: options.claudeDir || path.join(home, '.claude', 'projects') }
  ]

  const errorCounts = new Map()
  const correctionSamples = []
  const scannedBySource = {}

  for (const src of sources) {
    const files = walkRecentFiles(src.dir, cutoffMs, maxFilesPerSource * 3)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, maxFilesPerSource)
    scannedBySource[src.name] = files.length

    for (const file of files) {
      let text = ''
      try {
        text = readTailUtf8(file.path, 131072)
      } catch {
        continue
      }
      const matches = text.match(ERROR_LINE_RE) || []
      for (const raw of matches) {
        const clean = sanitizeSecrets(raw.replace(/\s+/g, ' ').trim()).text.slice(0, 96)
        if (!clean) continue
        errorCounts.set(clean, (errorCounts.get(clean) || 0) + 1)
      }

      if (correctionSamples.length < 8) {
        for (const line of text.split(/\r?\n/)) {
          if (correctionSamples.length >= 8) break
          const userText = extractUserText(line)
          if (!userText) continue
          if (CORRECTION_RE.test(userText)) {
            const snippet = sanitizeSecrets(userText.replace(/\s+/g, ' ').trim()).text.slice(0, 120)
            if (snippet && !correctionSamples.includes(snippet)) {
              correctionSamples.push(snippet)
            }
          }
        }
      }
    }
  }

  const topErrors = [...errorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([signature, count]) => ({ signature, count }))

  const skillsDir = options.skillsDir || path.join(home, '.agents', 'skills')
  const staleCutoffMs = nowMs - 30 * 86400 * 1000
  const staleSkills = []
  if (fs.existsSync(skillsDir)) {
    for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const skillFile = path.join(skillsDir, ent.name, 'SKILL.md')
      if (!fs.existsSync(skillFile)) continue
      try {
        const stat = fs.statSync(skillFile)
        if (stat.mtimeMs < staleCutoffMs) {
          staleSkills.push({ name: ent.name, lastModified: new Date(stat.mtimeMs).toISOString().slice(0, 10) })
        }
      } catch {
        // ignore
      }
    }
  }
  staleSkills.sort((a, b) => a.lastModified.localeCompare(b.lastModified))

  const agentsMdPath = options.agentsMdPath || path.join(home, 'ai-rules', 'AGENTS.md')
  let agentsStats = null
  if (fs.existsSync(agentsMdPath)) {
    const raw = fs.readFileSync(agentsMdPath, 'utf8')
    const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/).length
    const bytes = Buffer.byteLength(raw, 'utf8')
    agentsStats = { lines, bytes, estimatedTokens: Math.ceil(bytes / 4) }
  }

  const dispatchStats = scanDispatchStats(options, home, cutoffMs)

  return {
    scannedAt: new Date(nowMs).toISOString(),
    windowDays: days,
    scannedBySource,
    topErrors,
    correctionSamples,
    staleSkills: staleSkills.slice(0, 15),
    agentsStats,
    dispatchStats
  }
}

function scanDispatchStats(options, home, cutoffMs) {
  const dispatchLogPath = options.dispatchLogPath ||
    path.join(home, 'ai-rules', 'factory', '.runtime', 'dispatch-log.jsonl')
  const byRole = {}
  let total = 0
  if (fs.existsSync(dispatchLogPath)) {
    let text = ''
    try {
      text = readTailUtf8(dispatchLogPath, 2 * 1024 * 1024)
    } catch {
      text = ''
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let obj
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      if (obj.event !== 'dispatch_started') continue
      const ts = Date.parse(obj.timestamp)
      if (!Number.isFinite(ts) || ts < cutoffMs) continue
      total += 1
      const role = typeof obj.role === 'string' && obj.role ? obj.role : 'unknown'
      byRole[role] = (byRole[role] || 0) + 1
    }
  }
  const unknownCount = byRole.unknown || 0
  const knownTotal = total - unknownCount
  const reviewShare = knownTotal === 0 ? 0 : Math.round(((byRole.reviewer || 0) / knownTotal) * 100) / 100
  const skewed = knownTotal >= 5 && reviewShare > 0.7
  return { total, knownTotal, byRole, reviewShare, skewed }
}

export function renderRetroDraft(scan, weekLabel) {
  const lines = [
    `# 每周只读自省与减法草案（${weekLabel}）`,
    '',
    `- 扫描时间：${scan.scannedAt}`,
    `- 扫描窗口：最近 ${scan.windowDays} 天（Codex ${scan.scannedBySource.codex || 0} 份，Claude ${scan.scannedBySource.claude || 0} 份）`,
    `- 安全红线：本文件仅为只读草案，未修改任何规则、技能或代码；严禁由 Agent 自动生成新 Skill 或向 AGENTS.md 追加文字规则。`,
    '',
    '## 1. 规则体量体检（目标：35 行以内 / 约 600 token）',
    scan.agentsStats
      ? `- 当前全局 AGENTS.md：${scan.agentsStats.lines} 行 / ${scan.agentsStats.bytes} B / 约 ${scan.agentsStats.estimatedTokens} token（${scan.agentsStats.estimatedTokens > 700 ? '偏胖，建议做减法' : '健康'}）。`
      : '- 未找到全局 AGENTS.md。',
    '',
    '## 2. 高频报错信号（优先固化为 lint、单测或脚本报错）',
    ...(scan.topErrors.length > 0
      ? scan.topErrors.map(e => `- [${e.count} 次] ${e.signature}`)
      : ['- 近 7 天未检测到显著重复报错签名。']),
    '',
    '## 3. 近期用户纠正信号摘录（先问能否变成确定性检查）',
    ...(scan.correctionSamples.length > 0
      ? scan.correctionSamples.map(s => `- ${s}`)
      : ['- 近 7 天未检出显著纠正摘录。']),
    '',
    '## 4. 超过 30 天未更新的技能候选（人工评估是否归档减税）',
    ...(scan.staleSkills.length > 0
      ? scan.staleSkills.map(s => `- ${s.name}（最后修改：${s.lastModified}）`)
      : ['- 暂无超过 30 天未更新的技能。']),
    '',
    '## 5. 多智能体派发角色分布',
    ...renderDispatchStats(scan.dispatchStats, scan.windowDays),
    ''
  ]
  return lines.join('\n')
}

function renderDispatchStats(stats, windowDays = 7) {
  if (!stats || stats.total === 0) {
    return [`- 近 ${windowDays} 天未检测到派发记录。`]
  }
  const roles = Object.keys(stats.byRole).sort()
    .map(role => `- ${role}: ${stats.byRole[role]} 次`)
  const unknownCount = stats.byRole.unknown || 0
  const shareNote = unknownCount > 0
    ? `（已排除 ${unknownCount} 条历史无 role 记录，按 ${stats.knownTotal} 条已标记记录计算）`
    : ''
  const lines = [
    `- 派发总数：${stats.total}`,
    ...roles,
    `- reviewer 占比：${(stats.reviewShare * 100).toFixed(0)}%${shareNote}`
  ]
  if (stats.skewed) {
    lines.push('- 冷审占比超过 70%，建议提高 research 与 build 派发比例。')
  }
  return lines
}

export function runWeeklyRetro(options = {}) {
  const home = options.home || os.homedir()
  const now = options.nowMs ? new Date(options.nowMs) : new Date()
  const week = options.week || isoWeekLabel(now)
  const outDir = options.outDir || path.join(home, 'ai-rules', 'factory', '.runtime', 'retro')
  const scan = scanRecentSessions(options)
  const markdown = renderRetroDraft(scan, week)
  let outputPath = null
  if (!options.dryRun) {
    fs.mkdirSync(outDir, { recursive: true })
    outputPath = path.join(outDir, `${week}.md`)
    fs.writeFileSync(outputPath, markdown, 'utf8')
  }
  return { ok: true, week, outputPath, dryRun: Boolean(options.dryRun), scan, markdown }
}

function parseArgs(argv) {
  const out = { days: 7, dryRun: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--json') out.json = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--days') out.days = Number(argv[++i])
    else if (a === '--out-dir') out.outDir = argv[++i]
    else if (a === '--week') out.week = argv[++i]
    else throw new Error(formatUnknownOptionError(a, RETRO_OPTIONS))
  }
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('Usage: node factory/scripts/weekly-retro.mjs [--days 7] [--dry-run] [--out-dir <path>] [--json]')
    return
  }
  const res = runWeeklyRetro(args)
  if (args.json) console.log(JSON.stringify({ ...res, markdown: undefined }, null, 2))
  else console.log(res.outputPath ? `Retro draft written: ${res.outputPath}` : res.markdown)
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }))
    process.exit(1)
  }
}
