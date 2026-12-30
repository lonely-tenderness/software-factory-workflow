import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { containsPlaintextSecret, sanitizeSecrets } from '../lib/redact.mjs'
import { parseCliArgs } from './cli-args.mjs'
import { readJson, savePoolAtomic, withPoolLock } from '../lib/io.mjs'

export const coreSkills = [
  'multi-agent', 'shuo-ren-hua', 'ste-zh', 'course-review',
  'plan', 'answer-me-with-html', 'verify-first', 'create-verification', 'video-factory',
  'code-review', 'codebase-design', 'diagnosing-bugs', 'domain-modeling',
  'grill-with-docs', 'grilling', 'implement', 'implement-spec',
  'improve-codebase-architecture', 'pr', 'prototype', 'research', 'retro',
  'tdd', 'to-spec', 'to-tickets', 'writing-for-agents',
  // matt 上游补装（vendor/mattpocock-skills）
  'setup-matt-pocock-skills', 'wayfinder', 'triage', 'handoff', 'claude-handoff',
  'teach', 'git-guardrails-claude-code', 'wizard',
  // pstack 上游补装（vendor/pstack）
  'sharpen', 'reframe', 'interrogate', 'blast-radius', 'arena', 'swarm',
  'statechart', 'figure-it-out', 'how', 'why', 'show-me-your-work', 'benchmark-checklist', 'correct',
  'create-verification-skill', 'maintain-verification-skill',
  'create-formal-verification-skill', 'maintain-formal-verification-skill',
  // pstack 原则包
  'principle-foundational-thinking', 'principle-type-system-discipline',
  'principle-boundary-discipline', 'principle-model-the-domain',
  'principle-exhaust-the-design-space', 'principle-experience-first',
  'principle-redesign-from-first-principles',
  'principle-laziness-protocol', 'principle-subtract-before-you-add',
  'principle-minimize-reader-load', 'principle-never-block-on-the-human',
  'principle-test-behavior-not-implementation',
  'principle-guard-the-context-window',
  'principle-migrate-callers-then-delete-legacy-apis', 'principle-make-operations-idempotent',
  'principle-prove-it-works', 'principle-sequence-verifiable-units',
  'principle-encode-lessons-in-structure', 'principle-fix-root-causes',
  'principle-attack-the-premise',
  // potato 上游补装（vendor/potato-skills）
  'potato-save-skill'
]
export function configPaths({ home = os.homedir(), sourceRoot = path.resolve(import.meta.dirname, '../..'),
  appData = home === os.homedir() ? process.env.APPDATA : undefined, managedSkills = null } = {}) {
  const resolvedAppData = appData || path.join(home, 'AppData/Roaming')
  return {
    sourceRoot, skillRoot: path.join(home, '.agents/skills'),
    skillsManifest: path.join(sourceRoot, 'factory/skills-manifest.json'),
    vendorDir: path.join(sourceRoot, 'vendor'),
    managedSkills,
    rulesSource: path.join(sourceRoot, 'AGENTS.md'),
    profilesDir: path.join(sourceRoot, 'profiles'),
    codexAccountsDir: path.join(resolvedAppData, 'orca/codex-accounts'),
    opencodeRules: path.join(home, '.config/opencode/AGENTS.md'),
    backupRoot: path.join(sourceRoot, '.backup'),
    stateFile: path.join(sourceRoot, 'factory/.runtime/config-sync-state.json'),
    manifest: path.join(sourceRoot, 'mcp/manifest.json'),
    skills: {
      claude: path.join(home, '.claude/skills'), codex: path.join(home, '.codex/skills'),
      antigravity: path.join(home, '.gemini/config/skills')
    },
    mcp: {
      claude: path.join(home, '.claude.json'), codex: path.join(home, '.codex/config.toml'),
      antigravity: path.join(home, '.gemini/settings.json'),
      orca: path.join(resolvedAppData, 'orca/mcp-servers/.orca/bot-tools.json')
    },
    rules: {
      claude: path.join(home, '.claude/CLAUDE.md'), codex: path.join(home, '.codex/AGENTS.md'),
      antigravity: path.join(home, '.gemini/GEMINI.md')
    },
    hooks: {
      claude: [path.join(home, '.claude/settings.json')],
      codex: [path.join(home, '.codex/config.toml'), path.join(home, '.codex/hooks.json')],
      antigravity: [
        path.join(home, '.gemini/settings.json'),
        path.join(home, '.gemini/config/hooks.json'),
        path.join(home, '.gemini/config/plugins/rtk/hooks.json')
      ]
    }
  }
}
const read = file => {
  try { return fs.readFileSync(file, 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error; return '' }
}
const normText = text => String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd()
const joinRuleParts = parts => parts.map(normText).filter(Boolean).join('\n\n') + '\n'

export function applySkillFrontmatterOverlay(rawContent, { modelInvoked }) {
  const text = String(rawContent ?? '')
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text)
  if (!match) return text
  const [, openFence, body, closeFence] = match
  const rest = text.slice(match[0].length)
  const lines = body.split(/\r?\n/)
  const flagRe = /^disable-model-invocation\s*:/
  const filtered = lines.filter(line => !flagRe.test(line))
  const nextLines = modelInvoked
    ? filtered
    : [...filtered, 'disable-model-invocation: true']
  return `${openFence}${nextLines.join(eol)}${closeFence}${rest}`
}

export function loadSkillsManifest(paths) {
  if (!paths?.skillsManifest || !fs.existsSync(paths.skillsManifest)) return null
  const parsed = readJson(paths.skillsManifest, null)
  if (!parsed || typeof parsed !== 'object') return null
  const enableList = Array.isArray(parsed.enableList) ? parsed.enableList.filter(Boolean) : coreSkills
  const modelInvoked = Array.isArray(parsed.modelInvoked) ? parsed.modelInvoked.filter(Boolean) : []
  const maxModelInvoked = Number.isSafeInteger(parsed.maxModelInvoked) ? parsed.maxModelInvoked : 12
  const externalOnDemandSkills = Array.isArray(parsed.externalOnDemandSkills) ? parsed.externalOnDemandSkills.filter(Boolean) : []
  return {
    ...parsed,
    enableList,
    modelInvoked,
    modelInvokedSet: new Set(modelInvoked),
    maxModelInvoked,
    externalOnDemandSkills
  }
}

function resolveManagedSkillList(paths, manifest) {
  if (Array.isArray(paths?.managedSkills) && paths.managedSkills.length > 0) return paths.managedSkills
  return manifest?.enableList ?? coreSkills
}

function listInstalledSkillNames(skillRoot) {
  if (!skillRoot || !fs.existsSync(skillRoot)) return []
  return fs.readdirSync(skillRoot, { withFileTypes: true })
    .filter(e => (e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(skillRoot, e.name, 'SKILL.md')))
    .map(e => e.name)
    .sort()
}

export function enumerateRuleTargetPaths(paths) {
  const targets = [paths.rules.claude, paths.rules.codex, paths.rules.antigravity]
  if (paths.codexAccountsDir && fs.existsSync(paths.codexAccountsDir)) {
    for (const entry of fs.readdirSync(paths.codexAccountsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const homeDir = path.join(paths.codexAccountsDir, entry.name, 'home')
      if (fs.existsSync(homeDir)) {
        targets.push(path.join(homeDir, 'AGENTS.md'))
      }
    }
  }
  if (paths.opencodeRules) {
    targets.push(paths.opencodeRules)
  }
  return targets.filter(Boolean)
}

export function buildManagedRuleTargets(paths) {
  if (!paths.rulesSource || !paths.profilesDir || !fs.existsSync(paths.rulesSource) || !fs.existsSync(paths.profilesDir)) {
    return []
  }
  const base = read(paths.rulesSource)
  if (!normText(base)) return []
  const codexExpected = joinRuleParts([base, read(path.join(paths.profilesDir, 'codex.md'))])
  const targets = [
    { key: 'claude', target: paths.rules.claude, expected: joinRuleParts([base, read(path.join(paths.profilesDir, 'claude.md'))]) },
    { key: 'codex', target: paths.rules.codex, expected: codexExpected },
    { key: 'antigravity', target: paths.rules.antigravity, expected: joinRuleParts([base, read(path.join(paths.profilesDir, 'antigravity.md'))]) }
  ]
  if (paths.codexAccountsDir && fs.existsSync(paths.codexAccountsDir)) {
    for (const entry of fs.readdirSync(paths.codexAccountsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const homeDir = path.join(paths.codexAccountsDir, entry.name, 'home')
      if (fs.existsSync(homeDir)) {
        targets.push({
          key: `codex:${entry.name}`,
          target: path.join(homeDir, 'AGENTS.md'),
          expected: codexExpected
        })
      }
    }
  }
  if (paths.opencodeRules && fs.existsSync(path.dirname(paths.opencodeRules))) {
    targets.push({ key: 'opencode', target: paths.opencodeRules, expected: joinRuleParts([base]) })
  }
  return targets
}
const present = file => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }))
const reference = /^(?:\$\{[A-Z_][A-Z_0-9]*\}|\$[A-Z_][A-Z_0-9]*|%[A-Z_][A-Z_0-9]*%)$/i
export function validateManifest(value) {
  function visit(entry, location) {
    if (!entry || typeof entry !== 'object') return
    for (const [key, item] of Object.entries(entry)) {
      const next = location + '.' + key
      if (/(?:apikey|token|secret|password|authorization)/i.test(key.replace(/[_-]/g, '')) &&
          item != null && item !== '' && !(typeof item === 'string' && reference.test(item))) {
        throw new Error('Plaintext credential field at ' + next)
      }
      if (Array.isArray(item) && key === 'args') {
        for (const [index, arg] of item.entries()) {
          const credential = /^--?(?:api[-_]?key|token|secret|password)(?:=(.*))?$/i.exec(arg)
          if (credential && !reference.test(credential[1] ?? item[index + 1] ?? '')) {
            throw new Error('Plaintext credential argument at ' + next)
          }
        }
      }
      visit(item, next)
    }
  }
  visit(value, 'manifest')
  if (!value?.servers || Array.isArray(value.servers) || typeof value.servers !== 'object') {
    throw new Error('Manifest must contain a servers object')
  }
  return value
}

export function generateMcp(manifest, agent) {
  const entries = Object.entries(validateManifest(manifest).servers)
    .filter(([, server]) => server.enabled === true && server.agents?.includes(agent))
    .map(([name, server]) => {
      const { command, args = [], id, url, envRefs = [] } = { ...server, ...server.overrides?.[agent] }
      if (!command && !url) throw new Error('Missing command or URL for ' + name)
      if (agent === 'orca') return [name, { id: id ?? name, name, command, args, ...(url ? { url } : {}) }]
      const env = Object.fromEntries(envRefs.map(key => [key, '${' + key + '}']))
      return [name, { ...(command ? { command, args } : { url }), ...(envRefs.length && agent !== 'codex' ? { env } : {}),
        ...(envRefs.length && agent === 'codex' ? { env_vars: envRefs } : {}) }]
    })
  return agent === 'orca' ? entries.map(([, server]) => server) : Object.fromEntries(entries)
}

export function codexMcpNames(content) {
  return [...new Set([...content.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))(?=\s*[.\]])/gm)]
    .map(match => match[1] ?? match[2] ?? match[3]))]
}

function codexContent(original, servers) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  let insideMcp = false
  let multiline = null
  const kept = []
  for (const line of original.split(/\r?\n/)) {
    if (!multiline && /^\s*\[\[?\s*(?:"[^"]+"|'[^']+'|[\w-]+)\s*(?:\.|\])/.test(line)) {
      insideMcp = /^\s*\[\[?\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*(?:\.|\])/.test(line)
    }
    if (!insideMcp || /^\s*#/.test(line)) kept.push(line)
    if (multiline) {
      if (line.includes(multiline)) multiline = null
    } else {
      const start = /^\s*[^#=]+?=\s*("""|''')/.exec(line)
      if (start && !line.slice(start.index + start[0].length).includes(start[1])) multiline = start[1]
    }
  }
  const sections = Object.entries(servers).map(([name, server]) =>
    ['[mcp_servers.' + JSON.stringify(name) + ']', ...Object.entries(server).map(([key, value]) => key + ' = ' + JSON.stringify(value))].join(newline))
  const base = kept.join(newline)
  if (!sections.length) return base
  return (base ? base + (base.endsWith(newline) ? '' : newline) : '') + sections.join(newline + newline) + newline
}

function fingerprint(target) {
  const stat = fs.statSync(target)
  if (stat.isDirectory()) {
    return fs.readdirSync(target).sort().map(name => [name, fingerprint(path.join(target, name))])
  }
  return createHash('sha256').update(fs.readFileSync(target)).digest('hex')
}

export function inspectConfig(paths = configPaths()) {
  const manifest = validateManifest(readJson(paths.manifest))
  const skillsManifest = loadSkillsManifest(paths)
  const syncSkills = resolveManagedSkillList(paths, skillsManifest)
  const registeredSkillNames = new Set([
    ...(skillsManifest?.enableList ?? coreSkills),
    ...(skillsManifest?.externalOnDemandSkills ?? [])
  ])
  const unregisteredDiskSkills = listInstalledSkillNames(paths.skillRoot)
    .filter(name => !registeredSkillNames.has(name))
  const state = readJson(paths.stateFile, {})
  const agents = {}
  const changes = []
  const skills = []
  const skillOverlays = []
  const mcp = {}
  const rules = {}
  const hooks = {}
  const managedRules = buildManagedRuleTargets(paths)
  const managedRuleByAgent = new Map(managedRules.map(item => [item.key, item]))

  const overlayDriftedNames = new Set()
  if (skillsManifest?.overlayMode === 'enforce-model-invoked-allowlist' && fs.existsSync(paths.skillRoot)) {
    const installedNames = listInstalledSkillNames(paths.skillRoot)
    const overlayNames = [...new Set([...syncSkills, ...installedNames])].sort()
    const checkOverlayFile = (name, skillFile) => {
      if (!fs.existsSync(skillFile)) return
      const current = read(skillFile)
      const modelInvoked = skillsManifest.modelInvokedSet.has(name)
      const expected = applySkillFrontmatterOverlay(current, { modelInvoked })
      const drifted = current !== expected
      skillOverlays.push({ name, target: skillFile, modelInvoked, ok: !drifted, drift: drifted })
      if (drifted) {
        overlayDriftedNames.add(name)
        changes.push({ target: skillFile, content: expected })
      }
    }
    for (const name of overlayNames) {
      checkOverlayFile(name, path.join(paths.skillRoot, name, 'SKILL.md'))
    }
    // For local vertical skills outside syncSkills that exist as non-symlink copies in a client,
    // overlay their SKILL.md directly without copying whole multi-MB skill directories into backups.
    const syncSet = new Set(syncSkills)
    for (const root of Object.values(paths.skills)) {
      if (!root || !fs.existsSync(root)) continue
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (syncSet.has(entry.name)) continue
        const destDir = path.join(root, entry.name)
        const srcDir = path.join(paths.skillRoot, entry.name)
        if (!fs.existsSync(path.join(srcDir, 'SKILL.md'))) continue
        const destSkillFile = path.join(destDir, 'SKILL.md')
        if (!fs.existsSync(destSkillFile)) continue
        try {
          if (fs.realpathSync(destDir) === fs.realpathSync(srcDir)) continue
        } catch {}
        checkOverlayFile(entry.name, destSkillFile)
      }
    }
  }

  for (const [agent, target] of Object.entries(paths.mcp)) {
    const desired = generateMcp(manifest, agent)
    const original = read(target)
    const key = agent === 'orca' ? 'servers' : 'mcpServers'
    const document = agent === 'codex' ? null : readJson(target, {})
    const content = agent === 'codex' ? codexContent(original, desired) : null
    const drift = agent === 'codex' ? original !== content : !isDeepStrictEqual(document[key] ?? (agent === 'orca' ? [] : {}), desired)
    const before = agent === 'codex' ? codexMcpNames(original) :
      agent === 'orca' ? (document[key] ?? []).map(server => server.name) : Object.keys(document[key] ?? {})
    const after = agent === 'orca' ? desired.map(server => server.name) : Object.keys(desired)
    mcp[agent] = { target, drift, before, after, added: after.filter(name => !before.includes(name)),
      removed: before.filter(name => !after.includes(name)), desired }
    if (drift) changes.push({ target, content, document: document && { ...document, [key]: desired } })
    const agentSkills = []
    if (paths.skills[agent]) {
      for (const name of syncSkills) {
        const source = path.join(paths.skillRoot, name)
        const destination = path.join(paths.skills[agent], name)
        const available = fs.existsSync(path.join(source, 'SKILL.md'))
        const exists = fs.existsSync(destination)
        const linkedSame = available && exists && fs.realpathSync(source) === fs.realpathSync(destination)
        const copiedSame = available && exists && !linkedSame && !overlayDriftedNames.has(name) &&
          isDeepStrictEqual(fingerprint(source), fingerprint(destination))
        const same = linkedSame || copiedSame
        const item = { agent, name, source, target: destination, status: !available ? 'source-missing' :
          same ? 'current' : exists || present(destination) ? 'drifted' : 'missing' }
        skills.push(item)
        agentSkills.push(item)
        if (available && !same) changes.push({ target: destination, source })
      }
      const ruleFile = paths.rules[agent]
      const managedRule = managedRuleByAgent.get(agent)
      if (managedRule) {
        const synced = fs.existsSync(ruleFile) && normText(read(ruleFile)) === normText(managedRule.expected)
        rules[agent] = { target: ruleFile, ok: synced, drift: !synced }
        if (!synced) changes.push({ target: ruleFile, content: managedRule.expected })
      } else {
        rules[agent] = { target: ruleFile, ok: /ai-rules[\\/]AGENTS\.md/i.test(read(ruleFile)) }
      }
      const hookFiles = paths.hooks[agent]
      const hookText = hookFiles.map(read).join('\n')
      const rtk = /\brtk(?:-hook|\.exe|\.ps1|\.sh|\b)/i.test(hookText)
      const bridge = /pre-tool-guard\.mjs/i.test(hookText)
      const source = path.join(paths.sourceRoot, 'hooks/pre-tool-guard.mjs')
      hooks[agent] = { targets: hookFiles, source, sourceExists: fs.existsSync(source), rtk, bridge,
        ok: rtk && bridge && fs.existsSync(source) }
    }
    const skillsCount = agent === 'orca'
      ? (fs.existsSync(paths.skillRoot)
          ? fs.readdirSync(paths.skillRoot, { withFileTypes: true }).filter(e =>
              (e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(paths.skillRoot, e.name, 'SKILL.md'))).length
          : 0)
      : agentSkills.length
    agents[agent] = { skills: agentSkills, skillsCount, mcp: mcp[agent], rules: rules[agent], hooks: hooks[agent] }
  }
  for (const item of managedRules) {
    if (rules[item.key]) continue
    const synced = fs.existsSync(item.target) && normText(read(item.target)) === normText(item.expected)
    rules[item.key] = { target: item.target, ok: synced, drift: !synced }
    if (!synced) changes.push({ target: item.target, content: item.expected })
  }
  const driftedTargets = [...new Set([...changes.map(change => change.target),
    ...skills.filter(item => item.status === 'source-missing').map(item => item.source),
    ...Object.values(rules).filter(rule => !rule.ok).map(rule => rule.target),
    ...Object.values(hooks).filter(hook => !hook.ok).flatMap(hook => hook.targets)])]
  return { status: { ok: true, sourceRoot: paths.sourceRoot, backupRoot: paths.backupRoot,
    lastSyncAt: state.lastSyncAt ?? null, lastBackupDir: state.lastBackupDir ?? null,
    driftDetected: driftedTargets.length > 0, driftedTargets, agents, skills, skillOverlays, mcp, rules, hooks,
    unregisteredDiskSkills,
    applyCommand: 'node C:/Users/user/ai-rules/factory/scripts/config-sync.mjs --apply --confirm --json',
    rollbackCommand: 'node C:/Users/user/ai-rules/factory/scripts/config-sync.mjs --rollback latest --confirm --json' }, changes }
}

function fileContainsSecret(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    return containsPlaintextSecret(raw)
  } catch {
    return false
  }
}

function dirContainsSecret(dirPath) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (dirContainsSecret(full)) return true
    } else if (entry.isFile() && fileContainsSecret(full)) {
      return true
    }
  }
  return false
}

function snapshot(source, target, { allowSecretCopy = false } = {}) {
  const stat = fs.lstatSync(source)
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), target, process.platform === 'win32' ? 'junction' : 'dir')
    return { redacted: false }
  }
  if (stat.isFile()) {
    const raw = fs.readFileSync(source, 'utf8')
    if (!allowSecretCopy && containsPlaintextSecret(raw)) {
      fs.writeFileSync(target, sanitizeSecrets(raw).text, { mode: 0o600 })
      return { redacted: true }
    }
    fs.cpSync(source, target, { verbatimSymlinks: true, preserveTimestamps: true })
    return { redacted: false }
  }
  if (!allowSecretCopy && dirContainsSecret(source)) {
    throw new Error('Refusing to persist plaintext secret directory into backup: ' + source)
  }
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
  return { redacted: false }
}

function renameWithRetry(from, to, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      if ((error?.code === 'EPERM' || error?.code === 'EBUSY') && i < attempts - 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1))
        continue
      }
      throw error
    }
  }
}

function install(target, create) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temporary = target + '.config-sync-' + randomUUID()
  const displaced = temporary + '.old'
  try {
    if (create) create(temporary)
    if (present(target)) renameWithRetry(target, displaced)
    try {
      if (create) renameWithRetry(temporary, target)
    } catch (error) {
      if (present(displaced)) renameWithRetry(displaced, target)
      throw error
    }
    fs.rmSync(displaced, { recursive: true, force: true })
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

function restore(directory, entries, inMemoryOriginals = null) {
  for (const { target, index, existed, redacted } of entries) {
    if (existed && redacted) {
      if (inMemoryOriginals && inMemoryOriginals.has(target)) {
        const buf = inMemoryOriginals.get(target)
        install(target, temporary => fs.writeFileSync(temporary, buf, { mode: 0o600 }))
        continue
      }
      throw new Error('Cannot rollback redacted backup entry without risking credential loss: ' + target)
    }
    install(target, existed ? temporary => snapshot(path.join(directory, String(index)), temporary, { allowSecretCopy: true }) : null)
  }
}

export function syncConfig(paths = configPaths(), { link = fs.symlinkSync } = {}) {
  return withPoolLock(paths.stateFile, () => {
    const { changes, status } = inspectConfig(paths)
    if (!changes.length) return status
    const lastSyncAt = new Date().toISOString()
    const lastBackupDir = path.join(paths.backupRoot, 'config-sync-' + lastSyncAt.replace(/[:.]/g, '-') + '-' + randomUUID())
    fs.mkdirSync(lastBackupDir, { recursive: true, mode: 0o700 })
    const inMemoryOriginals = new Map()
    const entries = changes.map(({ target }, index) => {
      const existed = present(target)
      let redacted = false
      if (existed) {
        const stat = fs.lstatSync(target)
        if (stat.isFile() && fileContainsSecret(target)) {
          inMemoryOriginals.set(target, fs.readFileSync(target))
        }
        redacted = snapshot(target, path.join(lastBackupDir, String(index))).redacted
      }
      return { target, index, existed, redacted }
    })
    savePoolAtomic(path.join(lastBackupDir, 'backup.json'), { entries })
    const touched = []
    try {
      for (const [index, change] of changes.entries()) {
        touched.push(entries[index])
        install(change.target, temporary => {
          if (change.source) {
            try { link(change.source, temporary, process.platform === 'win32' ? 'junction' : 'dir') }
            catch { fs.cpSync(change.source, temporary, { recursive: true, dereference: true }) }
          } else if (change.document) savePoolAtomic(temporary, change.document)
          else fs.writeFileSync(temporary, change.content, { mode: 0o600 })
        })
      }
      savePoolAtomic(paths.stateFile, { lastSyncAt, lastBackupDir })
      pruneConfigBackups(paths.backupRoot, 5)
    } catch (error) {
      restore(lastBackupDir, touched.reverse(), inMemoryOriginals)
      throw error
    } finally {
      inMemoryOriginals.clear()
    }
    return inspectConfig(paths).status
  })
}

export function pruneConfigBackups(backupRoot, keep = 5) {
  if (!backupRoot || !fs.existsSync(backupRoot)) return 0
  const dirs = fs
    .readdirSync(backupRoot)
    .filter((name) => name.startsWith('config-sync-'))
    .map((name) => {
      const full = path.join(backupRoot, name)
      const stat = fs.lstatSync(full)
      return { name, full, isDir: stat.isDirectory() && !stat.isSymbolicLink(), mtimeMs: stat.mtimeMs }
    })
    .filter((item) => item.isDir)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const drop = dirs.slice(Math.max(1, keep))
  for (const item of drop) {
    fs.rmSync(item.full, { recursive: true, force: true })
  }
  return drop.length
}

export function rollbackConfig(paths, selector, confirm = false) {
  function operation() {
    const directory = selector === 'latest' ? readJson(paths.stateFile, {}).lastBackupDir : path.resolve(selector)
    if (!directory || path.dirname(directory) !== paths.backupRoot || !path.basename(directory).startsWith('config-sync-') ||
        fs.lstatSync(directory).isSymbolicLink()) throw new Error('Invalid config-sync backup directory')
    const { entries } = readJson(path.join(directory, 'backup.json'))
    const skillsManifest = loadSkillsManifest(paths)
    const syncSkills = resolveManagedSkillList(paths, skillsManifest)
    const installedNames = listInstalledSkillNames(paths.skillRoot)
    const allSkillNames = [...new Set([...syncSkills, ...installedNames])]
    const allowed = new Set([...Object.values(paths.mcp),
      ...enumerateRuleTargetPaths(paths),
      ...allSkillNames.map(name => path.join(paths.skillRoot, name, 'SKILL.md')),
      ...Object.values(paths.skills).flatMap(root => allSkillNames.flatMap(name => [
        path.join(root, name),
        path.join(root, name, 'SKILL.md')
      ]))])
    for (const { target, index, existed, redacted } of entries) {
      if (!allowed.has(target) || !Number.isSafeInteger(index) || index < 0 ||
          (existed && !present(path.join(directory, String(index))))) throw new Error('Invalid backup entry')
      if (confirm && existed && redacted) {
        throw new Error('Cannot rollback redacted backup entry without risking credential loss: ' + target)
      }
    }
    if (confirm) restore(directory, entries)
    return { ok: true, dryRun: !confirm, backupDir: directory, targets: entries.map(entry => entry.target) }
  }
  return confirm ? withPoolLock(paths.stateFile, operation) : operation()
}

export function summarizeConfigStatus(status) {
  const byAgent = {}
  for (const [agent, info] of Object.entries(status?.agents ?? {})) {
    const driftedSkills = (info.skills ?? []).filter(s => s.status !== 'current').map(s => `${s.name}:${s.status}`)
    byAgent[agent] = {
      skillsCount: info.skillsCount,
      driftedSkills,
      mcpDrift: Boolean(info.mcp?.drift),
      rulesOk: info.rules ? Boolean(info.rules.ok) : true,
      hooksOk: info.hooks ? Boolean(info.hooks.ok) : true
    }
  }
  const overlays = status?.skillOverlays ?? []
  return {
    ok: Boolean(status?.ok),
    driftDetected: Boolean(status?.driftDetected),
    driftedCount: (status?.driftedTargets ?? []).length,
    driftedTargets: status?.driftedTargets ?? [],
    overlaysTotal: overlays.length,
    overlaysDrifted: overlays.filter(item => item.drift).length,
    rules: Object.fromEntries(Object.entries(status?.rules ?? {}).map(([k, v]) => [k, Boolean(v?.ok)])),
    agents: byAgent,
    lastSyncAt: status?.lastSyncAt ?? null,
    lastBackupDir: status?.lastBackupDir ?? null
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseCliArgs({ options: {
      status: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
      confirm: { type: 'boolean' }, rollback: { type: 'string' }, 'check-drift': { type: 'boolean' },
      summary: { type: 'boolean' }, json: { type: 'boolean' }
    } })
    if ([values.status, values['dry-run'], values.apply, values.rollback, values['check-drift']].filter(Boolean).length > 1) {
      throw new Error('Choose one config-sync operation')
    }
    if (values.apply && !values.confirm) throw new Error('Apply requires explicit --confirm')
    const paths = configPaths()
    const rawResult = values.apply ? syncConfig(paths) : values.rollback ? rollbackConfig(paths, values.rollback, values.confirm) :
      inspectConfig(paths).status
    const shaped = values.summary && !values.rollback ? summarizeConfigStatus(rawResult) : rawResult
    console.log(JSON.stringify(values['dry-run'] ? { ...shaped, dryRun: true } : shaped, null, 2))
    if (values['check-drift'] && rawResult.driftDetected) process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 1
  }
}

