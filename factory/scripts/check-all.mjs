import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseCliArgs } from './cli-args.mjs'
import { configPaths, inspectConfig } from './config-sync.mjs'
import { resolveOrcaBin } from './dispatch-worker.mjs'
import { defaultTaskMetricsFile, findStaleRunningTasks } from './factory-metrics.mjs'

export const defaultRuleFiles = (home = os.homedir()) => [
  path.resolve(import.meta.dirname, '../../AGENTS.md'),
  path.join(home, '.agents/skills/multi-agent/SKILL.md'),
  path.join(home, '.agents/skills/multi-agent/references/env-and-quotas.md'),
  path.join(home, '.agents/skills/multi-agent/references/prompts.md'),
  path.join(home, '.agents/skills/multi-agent/references/review-loop.md'),
  path.join(home, '.gemini/GEMINI.md'),
  path.join(home, '.claude/CLAUDE.md'),
  path.join(home, '.codex/AGENTS.md')
]

export function checkBannedPhrases(
  files,
  banned = [
    '先议后派',
    'multi-agent.md',
    'course-study.md',
    'sync-skills.ps1',
    '正本第 9 节',
    '正本第 4 节',
    '必带 `--keep-open`',
    '强制加 `--keep-open`',
    '必加 `--keep-open`'
  ]
) {
  const hits = []
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8')
    for (const phrase of banned) {
      if (text.includes(phrase)) {
        hits.push({ file, phrase })
      }
    }
  }
  return hits
}

function walkCheckFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      walkCheckFiles(path.join(dir, entry.name), out)
    } else if (entry.isFile() && entry.name.endsWith('.checks.mjs')) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

export function discoverCheckFiles(scriptsDir, pluginsDir, hooksDir, libDir) {
  const scriptChecks = fs.existsSync(scriptsDir)
    ? fs
        .readdirSync(scriptsDir)
        .filter((f) => f.endsWith('.checks.mjs'))
        .sort()
        .map((f) => path.join(scriptsDir, f))
    : []
  const libChecks =
    libDir && fs.existsSync(libDir)
      ? fs
          .readdirSync(libDir)
          .filter((f) => f.endsWith('.checks.mjs'))
          .sort()
          .map((f) => path.join(libDir, f))
      : []
  const pluginChecks = walkCheckFiles(pluginsDir).sort()
  const hookChecks =
    hooksDir && fs.existsSync(hooksDir)
      ? fs
          .readdirSync(hooksDir)
          .filter((f) => f.endsWith('.checks.mjs'))
          .sort()
          .map((f) => path.join(hooksDir, f))
      : []
  return {
    scriptChecks,
    libChecks,
    pluginChecks,
    hookChecks,
    all: [...scriptChecks, ...libChecks, ...pluginChecks, ...hookChecks]
  }
}

export function discoverPluginDirs(pluginsDir) {
  if (!pluginsDir || !fs.existsSync(pluginsDir)) return []
  return fs
    .readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(pluginsDir, entry.name, 'orca-plugin.json')))
    .map((entry) => path.join(pluginsDir, entry.name))
    .sort()
}

export function runPluginChecks(
  pluginDirs,
  {
    orcaBin = resolveOrcaBin(),
    runPluginCmd = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 })
  } = {}
) {
  const installedByKey = new Map()
  if (pluginDirs.length > 0) {
    try {
      const listRaw = String(runPluginCmd(orcaBin, ['plugin', 'list', '--json']) ?? '').trim()
      const listParsed = JSON.parse(listRaw)
      for (const item of listParsed?.result?.plugins ?? []) {
        if (item?.pluginKey) {
          installedByKey.set(item.pluginKey, {
            contentHash: item?.source?.contentHash ?? null,
            isDev: Boolean(item?.isDev)
          })
        }
      }
    } catch {}
  }

  const plugins = []
  for (const pluginDir of pluginDirs) {
    const name = path.basename(pluginDir)
    const errors = []
    const runSubcommand = (sub) => {
      try {
        const raw = String(runPluginCmd(orcaBin, ['plugin', sub, pluginDir, '--json']) ?? '').trim()
        const parsed = JSON.parse(raw)
        const manifestErrors = parsed?.result?.errors ?? []
        const panelIssues = (parsed?.result?.panels ?? []).flatMap((p) => p?.issues ?? [])
        const editorIssues = (parsed?.result?.editors ?? []).flatMap((e) => e?.issues ?? [])
        const allIssues = [...manifestErrors, ...panelIssues, ...editorIssues]
        const ok = parsed?.ok === true && parsed?.result?.valid === true && allIssues.length === 0
        if (!ok) {
          errors.push(
            `${sub}: ${allIssues.length ? JSON.stringify(allIssues) : parsed?.error?.message || parsed?.error || 'failed'}`
          )
        }
        return { ok, parsed }
      } catch (error) {
        const msg = String(error?.stdout || error?.stderr || error?.message || error).trim().slice(0, 240)
        errors.push(`${sub}: ${msg}`)
        return { ok: false, parsed: null }
      }
    }
    const validateOk = runSubcommand('validate').ok
    const checkOk = runSubcommand('check').ok
    let syncOk = true
    let pluginKey = null
    if (installedByKey.size > 0) {
      try {
        const inspectRaw = String(runPluginCmd(orcaBin, ['plugin', 'inspect', pluginDir, '--json']) ?? '').trim()
        const inspectParsed = JSON.parse(inspectRaw)
        pluginKey = inspectParsed?.result?.plugin?.pluginKey ?? null
        const sourceHash = inspectParsed?.result?.contentHash ?? null
        const installed = pluginKey ? installedByKey.get(pluginKey) : null
        if (installed && !installed.isDev && installed.contentHash && sourceHash && installed.contentHash !== sourceHash) {
          syncOk = false
          errors.push(
            `stale-install: source ${sourceHash.slice(0, 8)} != installed ${installed.contentHash.slice(0, 8)}. Run: orca plugin update ${pluginKey}`
          )
        }
      } catch {}
    }
    plugins.push({
      name,
      ...(pluginKey ? { pluginKey } : {}),
      path: pluginDir,
      validateOk,
      checkOk,
      syncOk,
      ok: validateOk && checkOk && syncOk,
      errors
    })
  }
  return {
    ok: plugins.every((p) => p.ok),
    count: plugins.length,
    plugins
  }
}

export function runAllChecks({
  scriptsDir = import.meta.dirname,
  libDir = path.resolve(scriptsDir, '../lib'),
  pluginsDir = path.resolve(scriptsDir, '../plugins'),
  hooksDir = path.resolve(scriptsDir, '../../hooks'),
  metricsFile = defaultTaskMetricsFile,
  home = os.homedir(),
  maxBusyMinutes = 60,
  skipTests = false,
  skipPluginChecks = false,
  orcaBin = resolveOrcaBin(),
  runPluginCmd,
  ruleFiles = defaultRuleFiles(home)
} = {}) {
  const discovered = discoverCheckFiles(scriptsDir, pluginsDir, hooksDir, libDir)
  const checkFiles = discovered.all

  let testsOk = true
  let testSummary = 'skipped'
  const parseTestSummary = (text) => {
    const passMatch = text.match(/^[ℹ#]\s*pass\s+(\d+)/m)
    const failMatch = text.match(/^[ℹ#]\s*fail\s+(\d+)/m)
    if (!passMatch && !failMatch) return null
    return `${passMatch ? passMatch[1] : '?'} pass / ${failMatch ? failMatch[1] : '?'} fail`
  }
  if (!skipTests) {
    try {
      const out = execFileSync(process.execPath, ['--test', ...checkFiles], { encoding: 'utf8', windowsHide: true })
      testSummary = parseTestSummary(out) || 'ok'
    } catch (error) {
      testsOk = false
      const raw = String(error?.stdout || error?.stderr || error?.message || error).trim()
      testSummary = parseTestSummary(raw) || raw.slice(0, 300)
    }
  }

  const pluginDirs = discoverPluginDirs(pluginsDir)
  const pluginChecks = skipPluginChecks
    ? { ok: true, skipped: true, count: pluginDirs.length, plugins: [] }
    : runPluginChecks(pluginDirs, { orcaBin, ...(runPluginCmd ? { runPluginCmd } : {}) })

  const cfg = inspectConfig(configPaths({ home }))
  const driftDetected = Boolean(cfg.status?.driftDetected)
  const driftedTargets = cfg.status?.driftedTargets ?? []
  const staleBusy = findStaleRunningTasks(metricsFile, { maxBusyMinutes })
  const bannedHits = checkBannedPhrases(ruleFiles)

  const ok = testsOk && pluginChecks.ok && !driftDetected && staleBusy.length === 0 && bannedHits.length === 0
  return {
    ok,
    checkedAt: new Date().toISOString(),
    checks: {
      unitTests: {
        ok: testsOk,
        files: checkFiles.length,
        scriptFiles: discovered.scriptChecks.length,
        libFiles: discovered.libChecks.length,
        pluginFiles: discovered.pluginChecks.length,
        hookFiles: discovered.hookChecks.length,
        summary: testSummary
      },
      pluginChecks,
      configDrift: { ok: !driftDetected, driftDetected, driftedTargets },
      staleBusySessions: { ok: staleBusy.length === 0, count: staleBusy.length, sessions: staleBusy },
      bannedRulePhrases: { ok: bannedHits.length === 0, hits: bannedHits }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseCliArgs({
      options: {
        json: { type: 'boolean', default: false },
        'skip-tests': { type: 'boolean', default: false },
        'skip-plugin-checks': { type: 'boolean', default: false },
        'max-busy-minutes': { type: 'string', default: '60' },
        help: { type: 'boolean', short: 'h', default: false }
      }
    })
    if (values.help) {
      process.stdout.write(
        'Usage: node factory/scripts/check-all.mjs [--json] [--skip-tests] [--skip-plugin-checks] [--max-busy-minutes 60] [--help]\n'
      )
    } else {
      const result = runAllChecks({
        skipTests: Boolean(values['skip-tests']),
        skipPluginChecks: Boolean(values['skip-plugin-checks']),
        maxBusyMinutes: Number(values['max-busy-minutes']) || 60
      })
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      if (!result.ok) {
        process.exitCode = 1
      }
    }
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok: false, error: error.message }) + '\n')
    process.exitCode = 1
  }
}
