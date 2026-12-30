import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseCliArgs } from './cli-args.mjs'
import { pathToFileURL } from 'node:url'
import { configPaths, codexMcpNames } from './config-sync.mjs'
import { readJson, savePoolAtomic } from '../lib/io.mjs'

function read(file) {
  try { return fs.readFileSync(file, 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error; return '' }
}

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }) }
  catch (error) { if (error.code !== 'ENOENT') throw error; return [] }
}

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4)
}

function countSkills(root) {
  return entries(root).filter(entry => fs.existsSync(path.join(root, entry.name, 'SKILL.md'))).length
}

export function collectSkillContextTax(skillRoot) {
  const modelInvokedSkills = []
  let userInvokedCount = 0
  let modelInvokedDescBytes = 0
  for (const entry of entries(skillRoot)) {
    const file = path.join(skillRoot, entry.name, 'SKILL.md')
    if (!fs.existsSync(file)) continue
    const raw = read(file)
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] ?? ''
    if (/^disable-model-invocation\s*:\s*true\b/m.test(fm)) {
      userInvokedCount += 1
    } else {
      modelInvokedSkills.push(entry.name)
      const desc = /^description\s*:\s*(.*(?:\r?\n[ \t]+.*)*)/m.exec(fm)?.[1] ?? ''
      modelInvokedDescBytes += Buffer.byteLength(entry.name + '\n' + desc, 'utf8')
    }
  }
  modelInvokedSkills.sort()
  return {
    totalSkills: modelInvokedSkills.length + userInvokedCount,
    modelInvokedCount: modelInvokedSkills.length,
    userInvokedCount,
    modelInvokedSkills,
    modelInvokedDescBytes,
    estimatedDescTokens: Math.ceil(modelInvokedDescBytes / 4)
  }
}

function pluginCounts(root) {
  const result = { topLevel: 0, directories: 0, files: 0 }
  for (const entry of entries(root)) {
    if (entry.isDirectory()) {
      result.topLevel++
      result.directories++
      const nested = pluginCounts(path.join(root, entry.name))
      result.directories += nested.directories
      result.files += nested.files
    } else result.files++
  }
  return result
}

export function readAllowlist(env = process.env) {
  if (typeof env.ORCA_SKILL_ROOT_ALLOWLIST === 'string' && env.ORCA_SKILL_ROOT_ALLOWLIST.trim()) {
    return env.ORCA_SKILL_ROOT_ALLOWLIST.trim()
  }
  if (process.platform === 'win32') {
    try {
      const output = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', 'ORCA_SKILL_ROOT_ALLOWLIST'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const value = /ORCA_SKILL_ROOT_ALLOWLIST\s+REG_\w+[ \t]+([^\r\n]*)/i.exec(output)
      if (value) return value[1].trim()
    } catch (error) {
      if (error.status !== 1 && error.code !== 'ENOENT') throw error
    }
  }
  return env.ORCA_SKILL_ROOT_ALLOWLIST ?? ''
}

function normalizeRoot(root) {
  const resolved = path.resolve(root)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function collectBaseline(paths = configPaths(), allowlist = readAllowlist()) {
  const agents = {}
  const home = path.resolve(paths.skillRoot, '../..')
  const registry = [
    ['home-agents', paths.skillRoot], ['home-claude', paths.skills.claude], ['home-codex', paths.skills.codex],
    ['home-antigravity', paths.skills.antigravity], ['home-gemini', path.join(home, '.gemini/skills')],
    ...['.agents', '.claude', '.codex', '.cursor', '.github', '.qoder', '.opencode'].map(directory =>
      ['repo', path.resolve(directory, 'skills')])
  ]
  const scanRoots = [...new Set(registry.map(([, root]) => root))]
  const entries = allowlist.split(/[;,\r\n]+/).map(root => root.trim()).filter(Boolean)
  const allowed = new Set(entries.map(root => normalizeRoot(root.replace(/^~(?=[\\/]|$)/, home))))
  const filtered = new Set(registry.filter(([id, root]) =>
    !entries.length || entries.includes(id) || allowed.has(normalizeRoot(root))).map(([, root]) => root))
  const orcaServers = (readJson(paths.mcp.orca, {}).servers ?? []).map(server => server.name ?? server.id)
  for (const agent of Object.keys(paths.mcp)) {
    agents[agent] = {
      skills: paths.skills[agent] ? countSkills(paths.skills[agent]) : scanRoots.reduce((total, root) =>
        total + (filtered.has(root) ? countSkills(root) : 0), 0),
      mcp: agent === 'orca' ? orcaServers.length : agent === 'codex' ? codexMcpNames(read(paths.mcp.codex)).length :
        Object.keys(readJson(paths.mcp[agent], {}).mcpServers ?? {}).length
    }
  }
  const unfiltered = scanRoots.reduce((total, root) => total + countSkills(root), 0)
  const rules = read(path.join(paths.sourceRoot, 'AGENTS.md'))
  const skillContextTax = collectSkillContextTax(paths.skillRoot)
  return {
    capturedAt: new Date().toISOString(), agents, orcaServers, allowlist, skills: { unfiltered, filtered: agents.orca.skills, scanRoots },
    skillContextTax,
    plugins: pluginCounts(path.join(paths.skills.antigravity, '../plugins')),
    rules: { lines: rules ? rules.replace(/\r?\n$/, '').split(/\r?\n/).length : 0,
      bytes: Buffer.byteLength(rules), estimatedTokens: estimateTokens(rules) }
  }
}

export function compareBaselines(before, after) {
  const oldAgents = before.agents
  const oldOrca = before.orcaServers ?? before.orcaBotToolsServers
  const oldSkills = before.skills ?? {
    unfiltered: before.skillRootsBefore?.totalUnfilteredHomeEntries,
    filtered: before.skillRootsBefore?.totalUnfilteredHomeEntries
  }
  const oldPlugins = before.plugins ?? {
    topLevel: Array.isArray(before.geminiPlugins) ? before.geminiPlugins.length : undefined,
    files: before.geminiPluginsFileCount
  }
  const oldRuleTokens = before.rules?.estimatedTokens ??
    (Number.isFinite(before.agentsMdBytes) ? Math.ceil(before.agentsMdBytes / 4) : undefined)
  if (!Array.isArray(oldOrca)) throw new Error('Invalid baseline snapshot')
  const reduction = (previous, current) => Number.isFinite(previous) ? previous - current : null
  return { before, after, delta: {
    mcpReduced: oldAgents ? Object.keys(after.agents).reduce((total, agent) => total +
      (oldAgents[agent]?.mcp ?? 0) - after.agents[agent].mcp, 0) : null,
    orcaMcpReduced: oldOrca.length - after.orcaServers.length,
    skillsScanReduced: reduction(oldSkills.filtered, after.skills.filtered),
    unfilteredSkillsReduced: reduction(oldSkills.unfiltered, after.skills.unfiltered),
    cacheFilesRemoved: reduction(oldPlugins.files, after.plugins.files),
    cacheDirectoriesRemoved: reduction(oldPlugins.directories, after.plugins.directories),
    estimatedRuleTokensReduced: reduction(oldRuleTokens, after.rules.estimatedTokens)
  } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseCliArgs({ options: { json: { type: 'boolean' }, compare: { type: 'string' }, out: { type: 'string' } } })
    const baseline = collectBaseline()
    const result = values.compare ? compareBaselines(readJson(values.compare), baseline) : baseline
    if (values.out) savePoolAtomic(path.resolve(values.out), result)
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 1
  }
}

