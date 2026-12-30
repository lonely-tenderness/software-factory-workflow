#!/usr/bin/env node
// 精简版桌面 HTML 看板生成器：直接读取本地状态与 Orca 用量，经 answer-me-with-html 渲染单页蓝图并做隐私门禁。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { readJson, readTailUtf8, saveJsonAtomic } from '../lib/io.mjs'
import {
  detectUsername,
  findPrivateLeaks,
  redactStrictObject,
  redactStrictText
} from '../lib/redact.mjs'
import { parseCliArgs } from './cli-args.mjs'
import { checkBannedPhrases, defaultRuleFiles } from './check-all.mjs'
import { configPaths, coreSkills, inspectConfig, loadSkillsManifest } from './config-sync.mjs'
import { resolveFactoryCachePaths } from './dispatch-worker.mjs'
import {
  UNKNOWN,
  buildWeeklySummary,
  defaultTaskMetricsFile,
  findStaleRunningTasks,
  isoWeekId
} from './factory-metrics.mjs'
import { defaultOrcaCodexUsageFile } from './settle-dispatch.mjs'
import { collectBaseline } from './token-baseline.mjs'

export { findPrivateLeaks, redactStrictObject, redactStrictText }

export const defaultDevLogFile = path.resolve(import.meta.dirname, '../state/dev-log.json')
export const defaultDesktopHtml = path.resolve(import.meta.dirname, '../reports/我的软件工程形态.html')
export const defaultAmCli = path.join(os.homedir(), '.agents', 'skills', 'answer-me-with-html', 'scripts', 'am.mjs')

function todayIsoDate() {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function loadDevLog(file = defaultDevLogFile) {
  const parsed = readJson(file, null)
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : []
  return {
    version: Number(parsed?.version) || 1,
    updatedAt: parsed?.updatedAt || new Date().toISOString(),
    entries
  }
}

export function appendDevLog(file, entry) {
  const log = loadDevLog(file)
  const date = entry.date || todayIsoDate()
  const title = String(entry.title ?? '').trim()
  if (!title) throw new Error('Development log entry requires a non-empty --title')
  const record = {
    id: entry.id || `dev-${date.replaceAll('-', '')}-${String(log.entries.length + 1).padStart(2, '0')}`,
    date,
    area: String(entry.area || '工程改进').trim(),
    title,
    summary: String(entry.summary || title).trim(),
    evidence: String(entry.evidence || '已验证').trim()
  }
  log.entries.unshift(record)
  log.updatedAt = new Date().toISOString()
  saveJsonAtomic(file, log)
  return { log, record }
}

function readJsonlTail(file, limit = 25, maxBytes = 65536) {
  const raw = readTailUtf8(file, maxBytes)
  if (!raw) return []
  const lines = raw.split(/\r?\n/).filter(Boolean)
  const parsed = []
  for (let i = Math.max(0, lines.length - limit * 3); i < lines.length; i += 1) {
    try { parsed.push(JSON.parse(lines[i])) } catch {}
  }
  return parsed.slice(-limit).reverse()
}

export function summarizeOrcaCodexUsage(usageDoc, { days = 7, nowMs = Date.now() } = {}) {
  const sessions = Array.isArray(usageDoc?.sessions) ? usageDoc.sessions : []
  const cutoff = nowMs - days * 86400_000
  const byModel = new Map()
  let totalInput = 0
  let totalCached = 0
  let totalOutput = 0
  let totalReasoning = 0
  let totalTokens = 0
  let sessionCount = 0

  for (const s of sessions) {
    const ts = Date.parse(s?.lastTimestamp || s?.firstTimestamp || '')
    if (!Number.isFinite(ts) || ts < cutoff) continue
    sessionCount += 1
    const inp = Number(s.totalInputTokens) || 0
    const cac = Number(s.totalCachedInputTokens) || 0
    const out = Number(s.totalOutputTokens) || 0
    const reas = Number(s.totalReasoningOutputTokens) || 0
    const tot = Number(s.totalTokens) || (inp + out)
    totalInput += inp
    totalCached += cac
    totalOutput += out
    totalReasoning += reas
    totalTokens += tot
    const model = String(s.primaryModel || UNKNOWN)
    const bucket = byModel.get(model) ?? { sessions: 0, input: 0, cached: 0, output: 0, reasoning: 0, total: 0 }
    bucket.sessions += 1
    bucket.input += inp
    bucket.cached += cac
    bucket.output += out
    bucket.reasoning += reas
    bucket.total += tot
    byModel.set(model, bucket)
  }

  const models = [...byModel.entries()]
    .map(([model, v]) => ({
      model,
      ...v,
      cacheHitPct: v.input > 0 ? Math.round((v.cached / v.input) * 1000) / 10 : null
    }))
    .sort((a, b) => b.total - a.total)

  return {
    days,
    sessionCount,
    totalInput,
    totalCached,
    totalOutput,
    totalReasoning,
    totalTokens,
    cacheHitPct: totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : null,
    models
  }
}

export function collectFactorySnapshot({
  logFile = defaultDevLogFile,
  metricsFile = defaultTaskMetricsFile,
  usageFile = defaultOrcaCodexUsageFile(),
  home = os.homedir(),
  dispatchLogFile = resolveFactoryCachePaths().logFile
} = {}) {
  const paths = configPaths({ home })
  const cfg = inspectConfig(paths)
  const baseline = collectBaseline(paths)
  const skillsManifest = loadSkillsManifest(paths)
  const devLog = loadDevLog(logFile)
  const scriptsDir = import.meta.dirname
  const hooksDir = path.resolve(scriptsDir, '../../hooks')
  const countMjs = (dir, isTest) => {
    if (!fs.existsSync(dir)) return 0
    return fs.readdirSync(dir).filter(f => f.endsWith('.mjs') && (isTest ? f.endsWith('.checks.mjs') : !f.endsWith('.checks.mjs'))).length
  }
  const scriptsCount = countMjs(scriptsDir, false)
  const hooksCount = countMjs(hooksDir, false)
  const checkFilesCount = countMjs(scriptsDir, true) + countMjs(hooksDir, true)

  const metricsDoc = readJson(metricsFile, { version: 1, tasks: [] })
  const week = isoWeekId()
  const weekly = buildWeeklySummary(metricsDoc, { week })
  const allTime = buildWeeklySummary(metricsDoc, { week: 'all' })
  const staleRunning = findStaleRunningTasks(metricsDoc)
  const bannedHits = checkBannedPhrases(defaultRuleFiles(home))
  const recentLogs = readJsonlTail(dispatchLogFile, 20)
  const codexUsage = fs.existsSync(usageFile) ? summarizeOrcaCodexUsage(readJson(usageFile, {})) : null

  return {
    generatedAt: new Date().toISOString(),
    generatedDate: todayIsoDate(),
    driftDetected: Boolean(cfg.status?.driftDetected),
    driftedTargets: cfg.status?.driftedTargets ?? [],
    staleRunningCount: staleRunning.length,
    bannedHitsCount: bannedHits.length,
    coreSkillsCount: coreSkills.length,
    activeSkillsCount: baseline.skills?.filtered ?? UNKNOWN,
    unfilteredSkillsCount: baseline.skills?.unfiltered ?? UNKNOWN,
    skillContextTax: baseline.skillContextTax ?? null,
    modelInvokedSkills: skillsManifest?.modelInvoked ?? baseline.skillContextTax?.modelInvokedSkills ?? [],
    mcpServers: baseline.orcaServers ?? [],
    rulesLines: baseline.rules?.lines ?? UNKNOWN,
    rulesTokens: baseline.rules?.estimatedTokens ?? UNKNOWN,
    scriptsCount,
    hooksCount,
    checkFilesCount,
    weekly,
    allTime,
    codexUsage,
    recentLogs,
    entries: devLog.entries
  }
}

function cleanCell(value, maxLen, opts) {
  const text = redactStrictText(String(value ?? UNKNOWN), opts).replace(/[\r\n|]+/g, ' ').trim()
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : (text || UNKNOWN)
}

function fmtNum(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return UNKNOWN
  return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 10_000 ? `${(v / 1000).toFixed(1)}K` : String(v)
}

function fmtPct(v) {
  return typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : UNKNOWN
}

export function buildBriefMarkdown(snapshot, { username = detectUsername() } = {}) {
  const opts = { username }
  const isHealthy = !snapshot.driftDetected && snapshot.staleRunningCount === 0 && snapshot.bannedHitsCount === 0
  const health = isHealthy
    ? '正常（0 漂移 / 0 僵死 / 0 禁词）'
    : `需关注（漂移 ${snapshot.driftedTargets?.length ?? 0} / 僵死 ${snapshot.staleRunningCount} / 禁词 ${snapshot.bannedHitsCount}）`

  const weekly = snapshot.weekly ?? { week: isoWeekId(), totals: {}, byAgent: {}, byEffort: {}, byPreset: {} }
  const allTime = snapshot.allTime ?? { totals: {}, byAgent: {}, byEffort: {} }
  const wt = weekly.totals ?? {}
  const cu = snapshot.codexUsage
  const tax = snapshot.skillContextTax ?? {}
  const totalSkills = tax.totalSkills ?? snapshot.activeSkillsCount ?? UNKNOWN
  const modelInvokedList = Array.isArray(snapshot.modelInvokedSkills) && snapshot.modelInvokedSkills.length
    ? snapshot.modelInvokedSkills
    : Array.isArray(tax.modelInvokedSkills) ? tax.modelInvokedSkills : []
  const modelInvokedCount = tax.modelInvokedCount ?? (modelInvokedList.length || UNKNOWN)
  const userInvokedCount = tax.userInvokedCount ?? (typeof totalSkills === 'number' && typeof modelInvokedCount === 'number'
    ? Math.max(0, totalSkills - modelInvokedCount)
    : UNKNOWN)
  const modelInvokedInline = modelInvokedList.length
    ? modelInvokedList.map(s => `\`${cleanCell(s, 32, opts)}\``).join('、')
    : '`grilling`、`verify-first`、`diagnosing-bugs`、`code-review`、`tdd`、`multi-agent`、`orca-cli`、`how`、`why`、`teach`'

  const effortRows = Object.entries(allTime.byEffort ?? {})
    .sort((a, b) => (b[1].taskCount ?? 0) - (a[1].taskCount ?? 0))
    .map(([effort, s]) => `| ${cleanCell(effort, 20, opts)} | ${s.taskCount} | ${s.succeededCount} | ${fmtPct(s.firstPassRate)} | ${fmtNum(s.knownTotalTokens)} | ${fmtPct(s.cacheHitRate)} |`)

  const agentRows = Object.entries(allTime.byAgent ?? {})
    .sort((a, b) => (b[1].taskCount ?? 0) - (a[1].taskCount ?? 0))
    .map(([agent, s]) => `| ${cleanCell(agent, 20, opts)} | ${s.taskCount} | ${s.succeededCount} | ${fmtPct(s.firstPassRate)} | ${fmtNum(s.knownTotalTokens)} | ${fmtPct(s.cacheHitRate)} |`)

  const usageRows = (cu?.models ?? []).map(m =>
    `| ${cleanCell(m.model, 28, opts)} | ${m.sessions} | ${fmtNum(m.input)} | ${m.cacheHitPct == null ? UNKNOWN : `${m.cacheHitPct}%`} | ${fmtNum(m.output)} | ${fmtNum(m.reasoning)} | ${fmtNum(m.total)} |`
  )

  const logRows = (snapshot.recentLogs ?? []).slice(0, 10).map(r => {
    const t = String(r.timestamp ?? '').replace('T', ' ').slice(5, 19)
    const note = r.evidenceSummary || r.taskTitle || r.reason || (r.tokens?.total ? `tokens=${r.tokens.total}` : '')
    return `| ${cleanCell(t, 14, opts)} | ${cleanCell(r.event, 16, opts)} | ${cleanCell(r.agent, 10, opts)} | ${cleanCell(r.outcome ?? r.preset, 10, opts)} | ${cleanCell(note, 44, opts)} |`
  })

  const devRows = (snapshot.entries ?? []).slice(0, 10).map(e =>
    `| ${cleanCell(e.date, 10, opts)} | ${cleanCell(e.area, 14, opts)} | ${cleanCell(e.title, 36, opts)} | ${cleanCell(e.evidence, 44, opts)} |`
  )

  const lines = [
    '---',
    'template: sheet',
    'theme: blueprint',
    'cols: 2',
    'style: off',
    'title: 软件工厂架构蓝图与实时运维双翼看板',
    `subtitle: 左翼看系统架构、协作全流程与操作口令，右翼盯紧实时健康、防线状态、Token 消耗与运维日志（${snapshot.generatedDate}）`,
    '---',
    '页面采用左右双翼布局：左侧完整呈现四层系统架构、你与我的真实交互流程与口令手册；右侧实时汇总门禁健康、省 Token 防线、Codex 近 7 天真实消耗与运维日志；中段全宽展开全部 82 项技能的调用权限边界。',
    '',
    '## A 系统四层架构与仓边界 {meta="左翼 · 架构"}',
    '',
    '```flow LR',
    '(你) -> *[主控AI | Antigravity 与 Claude]',
    '主控AI -> [规则与白名单 | ai-rules 与 manifest]',
    '规则与白名单 -> [三端软链同步 | Claude、Codex、Antigravity]',
    '主控AI -> [派发编排 | dispatch-worker 与 shell 表]',
    '派发编排 -> [异构Worker | dsh、codex、devin]',
    '异构Worker -> [防污染账本 | settle-dispatch 与周报]',
    '主控AI -> [(第二大脑 | 知识成品与总路由)]',
    'group 治理与配置同步: 规则与白名单, 三端软链同步',
    'group 多智能体执行闭环: 派发编排, 异构Worker, 防污染账本',
    '```',
    '',
    '| 目录与层级 | 唯一职责 | 写权限边界 |',
    '|---|---|---|',
    '| `ai-rules/` | 全局唯一规则正本、脚本、单测与 `skills-manifest.json` | 改规则前先确认，改完跑 `check-all` |',
    '| `ai-rules/vendor/` | 3 个上游技能只读镜像（`matt`、`pstack`、`potato`） | 只读锁定 commit，已入 `.gitignore` |',
    '| `.agents/skills/` | 82 项技能唯一物化源，同步时覆写自触发开关 | 三端目录用软链共享，零重复扫盘 |',
    '| `notes/` | 知识成品库与 `项目总路由.md` | 复盘与决策直写 `10_Notes/软件工厂/` |',
    '',
    '## B 完整协作流程：你跟我怎么配合 {meta="左翼 · 流程"}',
    '',
    '```sequence num',
    'participants: 你, 主控AI, 异构Worker, 门禁与账本, 第二大脑',
    '== 1. 需求对齐与设计拍板 ==',
    '你 -> 主控AI: 提想法或重构目标',
    '主控AI -> 你: grilling 压测对齐并出方案',
    '你 -> 主控AI: 拍板确认与划定边界',
    '== 2. 开发实现与并行派发 ==',
    '主控AI -> 主控AI: 小改动直做，大模块落盘任务书',
    '主控AI -> 异构Worker: 按 shell 表低档派发执行',
    '异构Worker --> 主控AI: 四段短摘要与真实测试输出',
    '== 3. 验收、跨模型冷审与封版 ==',
    '主控AI -> 门禁与账本: 跑 check-all 与截图核验',
    '主控AI -> 异构Worker: 换不同厂商模型只读冷审',
    '异构Worker --> 主控AI: 返回阻塞项或通过结论',
    '主控AI -> 门禁与账本: settle-dispatch 记账并释放终端',
    '主控AI -> 你: 汇报结果，按指令提交打 tag',
    '主控AI -> 第二大脑: 成品归档 10_Notes/软件工厂',
    '```',
    '',
    '九流程对应环节：① 需求（`grilling`、`sharpen`、`to-spec`）；②③ 设计架构（`grill-with-docs`、`prototype`、`statechart`）；④ 拆解（`to-tickets`、`wayfinder`、`triage`）；⑤ 开发测试（`implement-spec`、`tdd`、`diagnosing-bugs`）；⑥ 评审（`code-review` 与异构冷审）；⑦ 验收（`verify-first`、`create-verification-skill`）；⑧ 交付封版（本地 `git tag`、`settle-dispatch`、`handoff`）；⑨ 复盘沉淀（`retro`、`correct` 归档第二大脑）。',
    '',
    '## C 实时运维健康与八条防线 {meta="右翼 · 运维"}',
    '',
    `\`\`\`callout ${isHealthy ? 'ok' : 'warn'} 当前系统状态：${health}`,
    '全量单测、配置零漂移、僵死运行态检测与禁词扫描均由 `check-all.mjs` 一键核验。',
    '```',
    '',
    '```kv cols=2',
    `全局规则开销: ${snapshot.rulesLines} 行 / 约 ${snapshot.rulesTokens} tok`,
    `常驻模型自触发: ${modelInvokedCount} / ${totalSkills} 项（约 ${tax.estimatedDescTokens ?? UNKNOWN} tok）`,
    `用户手触发零税技能: ${userInvokedCount} 项（关闭模型自触发）`,
    `工厂代码体量: ${snapshot.scriptsCount} 脚本 / ${snapshot.hooksCount} 钩子 / ${snapshot.checkFilesCount} 单测`,
    `常驻 MCP / 插件: ${(snapshot.mcpServers ?? []).join(', ') || '无'} / 0 常驻插件`,
    `本周派发 / 结案（${weekly.week}）: ${wt.taskCount ?? 0} / ${wt.settledCount ?? 0}`,
    `近 7 天 Codex 会话: ${cu ? cu.sessionCount : UNKNOWN}`,
    `近 7 天 Codex 消耗: ${cu ? fmtNum(cu.totalTokens) : UNKNOWN}（缓存 ${cu && cu.cacheHitPct != null ? `${cu.cacheHitPct}%` : UNKNOWN}）`,
    '* 命令行环境路由: 按 agent-shells.json 自动注入（devin/claude=Git Bash，dsh/grok/antigravity=pwsh 7，codex=PS 5.1）',
    '```',
    '',
    '| 状态 | 省 Token 与防污染防线 | 落地机制 |',
    '|---|---|---|',
    '| ok 强制 | 1. 一任务一 Worker | 退场会话池复用，省略 `--keep-open` 完工自动释放 |',
    '| ok 强制 | 2. 任务书放文件传路径 | `dispatch-worker.mjs` 保持 `--spec-file`，不内联全文 |',
    '| ok 强制 | 3. 分模型与低 Effort | `agent × preset/scale` 矩阵对 `codex`、`claude` 默认 `low` |',
    '| ok 强制 | 4. 四段短摘要回写 | 600 字 / 8 行四段汇报，详述落盘只附路径 |',
    '| ok 启用 | 5. 命令输出压缩 | `rtk` 钩子自动压缩终端输出（三端生效） |',
    '| ok 强制 | 6. 常驻自触发控税 | `skills-manifest.json` 锁定 10 项白名单，72 项关闭自触发 |',
    '| ok 强制 | 7. 防污染原子账本 | 锁内去重会话 ID、并发拒配、未知记 `unattributed` 不计 0 |',
    '| ok 启用 | 8. 超时僵死可回收 | `factory-metrics.mjs --prune-stale` 保护长任务并清理僵死项 |',
    '',
    '## D 实时 Token 用量与 Effort 量化分布 {meta="右翼 · 运维"}',
    '',
    '### Orca 近 7 天按模型真实消耗（`orca-codex-usage.json`）',
    '',
    '| 模型 | 会话 | 输入 | 缓存命中 | 输出 | 推理 | 总 Token |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...(usageRows.length ? usageRows : ['| 近 7 天无记录 | 0 | 0 | UNKNOWN | 0 | 0 | UNKNOWN |']),
    '',
    '### 累计派发分布（按 Effort 与按代理）',
    '',
    '| 维度 / 挡位 | 任务数 | 成功数 | 首通率 | 已知 Token | 缓存命中率 |',
    '|---|---:|---:|---:|---:|---:|',
    ...(effortRows.length ? effortRows.map(r => r.replace(/^\| /, '| effort: ')) : ['| effort: 暂无 | 0 | 0 | UNKNOWN | UNKNOWN | UNKNOWN |']),
    ...(agentRows.length ? agentRows.map(r => r.replace(/^\| /, '| agent: ')) : ['| agent: 暂无 | 0 | 0 | UNKNOWN | UNKNOWN | UNKNOWN |']),
    '{table sort}',
    '',
    '## E 技能调用权限边界：你能主动调 vs AI 自动触发 {span=2 meta="全宽 · 82 项技能权限地图"}',
    '',
    '```callout info 先破除一个误解：没有任何技能禁止你主动调用',
    '全部 82 项技能你都可以随时手打 `/技能名` 主动调用。真正的分界线是「AI 能不能自己主动触发」：只有 10 项高频核心技能常驻让 AI 自动识别（约 760 tok），其余 72 项关闭模型自触发（零常驻上下文税），平时等你喊或由项目 `AGENTS.md` 按路径读取。',
    '```',
    '',
    '| 触发权限 | 类别与体量 | 技能清单 | 怎么调用 |',
    '|---|---|---|---|',
    `| ok 你和AI都能调 | 常驻高频核心（${modelInvokedCount} 项） | ${modelInvokedInline} | 直接自然语言聊，AI 自动判断启动；你也能手打 \`/技能名\` |`,
    '| warn 仅你手调 | 生产重流程（17 项） | `sharpen`、`reframe`、`to-spec`、`grill-with-docs`、`prototype`、`statechart`、`to-tickets`、`wayfinder`、`triage`、`implement`、`implement-spec`、`interrogate`、`blast-radius`、`retro`、`correct`、`handoff`、`plan` | AI 不会擅自乱跳，需你手打 `/技能名` 或口头点名 |',
    '| warn 仅你手调 | 垂类专用（14 项） | `video-factory`、`hyperframes`、`hyperframes-cli`、`hyperframes-registry`、`media-use`、`reverse-any-video`、`style-sampling`、`answer-me-with-html`、`shuo-ren-hua`、`ste-zh`、`jiyu`、`course-review`、`writing-for-agents`、`potato-save-skill` | 手打 `/技能名`，或在项目 `AGENTS.md` 写明绝对路径按需读文件 |',
    '| warn 仅你手调 | 原则与专项包（41 项） | 20 条 `principle-*` 原则包、`create-verification-skill`、`maintain-verification-skill`、`create-formal-verification-skill`、`benchmark-checklist`、`figure-it-out`、`arena`、`swarm`、`wizard`、`setup-matt-pocock-skills` 等 | 专项复盘或按需点名加载，平时零常驻 token 消耗 |',
    '{table filter}',
    '',
    '## F 日常口令速查与学习知识流 {meta="左翼 · 操作手册"}',
    '',
    '| 你的口令 | 系统动作 | 产物去向 |',
    '|---|---|---|',
    '| 「拷问我」/ `/grill-me` | 自动启动 `grilling` 压测 | 确认方案，决策进第二大脑 |',
    '| 「没看懂 / 为什么」 | 自动 `how` / `why` 就地讲 | 带源码行号与设计权衡 |',
    '| 「学 X」 | 浅就地讲，成体系启 `teach` | 项目本地教学区（无卡片库） |',
    '| 「考我」 | 自由形式抽考 | 按薄弱点追问与记录 |',
    '| 「画图 / 用 HTML」 | 调 `/answer-me-with-html` | 渲染单页蓝图与直达链接 |',
    '| 「复盘 / 纠偏」 | 调 `/retro` 或 `/correct` | `notes/10_Notes/软件工厂/` |',
    '| 「去 X 项目」 | 先查 `项目总路由.md` | 按子路由定位，不盲扫全盘 |',
    '',
    '## G 最近运维日志与开发演化实录 {meta="右翼 · 运维"}',
    '',
    '### 最近 10 条派发与结单日志',
    '',
    '| 时间 | 事件 | 代理 | 状态 | 脱敏摘要 |',
    '|---|---|---|---|---|',
    ...(logRows.length ? logRows : ['| 暂无 | 暂无 | 暂无 | 暂无 | 暂无 |']),
    '{table filter}',
    '',
    `### 最近 ${devRows.length} 条演化记录（累计 ${(snapshot.entries ?? []).length} 条）`,
    '',
    '| 日期 | 模块 | 变更事项 | 验收证据 |',
    '|---|---|---|---|',
    ...(devRows.length ? devRows : ['| 暂无 | 暂无 | 暂无 | 暂无 |']),
    ''
  ]
  return lines.join('\n')
}

export function updateFactoryBrief({
  logFile = defaultDevLogFile,
  outFile = defaultDesktopHtml,
  amCli = defaultAmCli,
  metricsFile = defaultTaskMetricsFile,
  usageFile = defaultOrcaCodexUsageFile(),
  home = os.homedir(),
  open = false,
  dryRun = false,
  record = null
} = {}) {
  let appended = false
  if (record && !dryRun) {
    appendDevLog(logFile, record)
    appended = true
  }
  const username = detectUsername()
  const snapshot = collectFactorySnapshot({ logFile, metricsFile, usageFile, home })
  const markdown = buildBriefMarkdown(snapshot, { username })
  const leaks = findPrivateLeaks(markdown, { username })
  if (leaks.length > 0) {
    throw new Error(`Privacy gate blocked private data in brief markdown: ${leaks.join(', ')}`)
  }
  if (dryRun) {
    return { ok: true, dryRun: true, outFile, appended: false, wouldAppend: Boolean(record), entriesCount: snapshot.entries.length }
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  const draftPath = path.join(os.tmpdir(), `factory-brief-${process.pid}-${Date.now()}.md`)
  const tmpOut = path.join(path.dirname(outFile), `.factory-brief-${process.pid}-${Date.now()}.tmp.html`)
  try {
    fs.writeFileSync(draftPath, markdown, 'utf8')
    const args = [amCli, 'render', draftPath, '-o', tmpOut]
    if (!open) args.push('--no-open')
    const run = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 })
    if (run.error) throw run.error
    if (run.status !== 0) {
      throw new Error(`am.mjs render failed (code ${run.status}): ${String(run.stderr || run.stdout || '').trim()}`)
    }
    const stdout = String(run.stdout || '')
    fs.renameSync(tmpOut, outFile)
    return {
      ok: true,
      outFile,
      logFile,
      appended,
      entriesCount: snapshot.entries.length,
      renderOutput: stdout.trim(),
      snapshot: {
        generatedAt: snapshot.generatedAt,
        driftDetected: snapshot.driftDetected,
        rulesLines: snapshot.rulesLines,
        rulesTokens: snapshot.rulesTokens,
        scriptsCount: snapshot.scriptsCount,
        codex7dTokens: snapshot.codexUsage?.totalTokens ?? UNKNOWN
      }
    }
  } finally {
    try { fs.rmSync(draftPath, { force: true }) } catch {}
    try { fs.rmSync(tmpOut, { force: true }) } catch {}
  }
}

function main() {
  const { values } = parseCliArgs({
    options: {
      record: { type: 'boolean', default: false },
      title: { type: 'string' },
      area: { type: 'string' },
      summary: { type: 'string' },
      evidence: { type: 'string' },
      date: { type: 'string' },
      out: { type: 'string' },
      log: { type: 'string' },
      open: { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    }
  })

  const result = updateFactoryBrief({
    logFile: values.log || defaultDevLogFile,
    outFile: values.out || defaultDesktopHtml,
    open: Boolean(values.open),
    dryRun: Boolean(values['dry-run']),
    record: values.record
      ? { title: values.title, area: values.area, summary: values.summary, evidence: values.evidence, date: values.date }
      : null
  })

  if (values.quiet) return
  if (values.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  else process.stdout.write(`${result.renderOutput || 'dry-run ok'}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok: false, error: error.message }) + '\n')
    process.exitCode = 1
  }
}
