import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  emitHookResponse,
  extractToolContext,
  formatHookResponse,
  isAntigravityHookPayload,
  readStdinPayload
} from './_lib/hook-io.mjs'

export { extractToolContext, formatHookResponse, isAntigravityHookPayload }

const ALLOWED_SUBAGENT_TYPES = new Set(['image-generator'])

const GIT_WORKTREE_REMOVE_RE =
  /(?:^|[\s;&|()])(?:rtk\s+)?git(?:\.exe)?(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))*\s+worktree\s+remove\b/i
const ORCA_WORKSPACE_HINT_RE = /(?:orca[\\/]+workspaces|my-own-software|orca-dev)/i

const ORCA_WORKER_START_RE =
  /^\s*(?:&\s*)?(?:rtk\s+)?(?:wsl(?:\.exe)?\s+(?:(?:(?:-d|--distribution|-u|--user|--cd)\s+\S+|-\w+)\s+)*(?:(?:-e|--exec|--)\s+)?)?(?:(?:"(?:[^"]*[/\\])?orca(?:\.exe)?"|'(?:[^']*[/\\])?orca(?:\.exe)?'|(?:[^\s"'`]*[/\\])?orca(?:\.exe)?|\$orca))\s+orchestration\s+worker-start\b/i
const HELP_FLAG_RE = /(?:^|\s)(?:--help|-h)(?:\s|$)/i

const SAFE_CLASH_SCRIPT_RE = /safe-clash-tun\.mjs\b/i
const MIHOMO_CONFIGS_ENDPOINT_RE =
  /(?:127\.0\.0\.1|localhost):9097\/configs\b|['"`]\/configs(?:\?[^'"`]*)?['"`]/i
const HTTP_MUTATE_RE =
  /(?:\b(?:PATCH|PUT)\b|-X\s*(?:PATCH|PUT)\b|-Method\s+(?:Patch|Put)\b|method\s*:\s*['"](?:PATCH|PUT)['"])/i
const CLASH_CORE_DISK_FILE_RE =
  /io\.github\.clash-verge-rev\.clash-verge-rev[\\/](?:config|verge)\.yaml\b/i
const SHELL_WRITE_HINT_RE =
  /(?:Set-Content|Out-File|Add-Content|Copy-Item|Move-Item|writeFileSync|writeFile\b|>>?|\btee\b|\bsed\s+-i\b)/i
const CLASH_BACKUP_PATH_RE = /io\.github\.clash-verge-rev\.clash-verge-rev[\\/]backups[\\/]/i
const FILE_WRITE_TOOL_RE = /^(?:edit_file|write_file|Edit|Write|MultiEdit)$/i
const SUBAGENT_TOOL_RE = /^invoke_subagent$/i

let cachedClashDetector = null
async function defaultIsClashVergeRunning() {
  if (!cachedClashDetector) {
    const mod = await import('../factory/scripts/safe-clash-tun.mjs')
    cachedClashDetector = mod.isClashVergeRunningWindows
  }
  return cachedClashDetector()
}

export function splitCommandSegments(command) {
  if (typeof command !== 'string' || command.trim().length === 0) return []
  const segments = []
  let current = ''
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote) {
      current += ch
      if (ch === quote && command[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

function extractSubagentType(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const input =
    payload.toolCall?.args ?? payload.tool_input ?? payload.toolInput ?? payload.input ?? payload
  if (!input || typeof input !== 'object') return ''
  for (const candidate of [input.TypeName, input.typeName, input.type_name, input.type]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return ''
}

function isBackupCopyOnly(command) {
  if (!/(?:Copy-Item|\bcp\b|\bcopy\b)/i.test(command)) return false
  const lines = command
    .split(/\r?\n|;/)
    .map((l) => l.trim())
    .filter(Boolean)
  const touchedLines = lines.filter((l) => CLASH_CORE_DISK_FILE_RE.test(l))
  if (touchedLines.length === 0) return false
  return touchedLines.every((l) => {
    if (!/(?:Copy-Item|\bcp\b|\bcopy\b)/i.test(l)) return false
    const srcMatch = l.match(CLASH_CORE_DISK_FILE_RE)
    const dstMatch = l.match(/backups[\\/]/i)
    return Boolean(srcMatch && dstMatch && dstMatch.index > srcMatch.index)
  })
}

export async function evaluatePreToolGuard(payload, options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const isClashRunningFn = options.isClashVergeRunning ?? defaultIsClashVergeRunning
  const { toolName, command, targetPath } = extractToolContext(payload)

  // 1. Native invoke_subagent guard (only image-generator is allowed)
  if (SUBAGENT_TOOL_RE.test(toolName)) {
    if (env.ORCA_ALLOW_INVOKE_SUBAGENT === '1') return { action: 'allow', blocked: false }
    const typeName = extractSubagentType(payload)
    if (ALLOWED_SUBAGENT_TYPES.has(typeName)) return { action: 'allow', blocked: false }
    return {
      action: 'deny',
      blocked: true,
      rule: 'invoke-subagent-guard',
      reason:
        `Blocked: native invoke_subagent (TypeName=${typeName || 'unknown'}) is disabled by factory-guardrails. ` +
        'Use `node C:/Users/user/ai-rules/factory/scripts/dispatch-worker.mjs --preset <research|build|review>` ' +
        '(default lightweight tier: dsh/devin) instead. Only TypeName=image-generator is allowed.'
    }
  }

  // 2. File-write guard against live Clash Verge config overwrite
  if (
    FILE_WRITE_TOOL_RE.test(toolName) &&
    targetPath &&
    CLASH_CORE_DISK_FILE_RE.test(targetPath) &&
    !CLASH_BACKUP_PATH_RE.test(targetPath) &&
    (await isClashRunningFn())
  ) {
    return {
      action: 'deny',
      blocked: true,
      rule: 'clash-live-disk-overwrite',
      reason:
        'Blocked: clash-verge.exe is currently running, so editing config.yaml or verge.yaml on disk will be overwritten by cached app state on exit. Change it in Clash Verge UI, or quit Clash Verge before editing disk files (verify via `node C:/Users/user/ai-rules/factory/scripts/safe-clash-tun.mjs --check-disk-writable`).'
    }
  }

  if (!command) return { action: 'allow', blocked: false }

  // 3. Windows NTFS junction-safe git worktree remove guard
  if (GIT_WORKTREE_REMOVE_RE.test(command)) {
    const effectiveCwd =
      typeof payload?.cwd === 'string' && payload.cwd.trim().length > 0 ? payload.cwd : cwd
    if (ORCA_WORKSPACE_HINT_RE.test(command) || ORCA_WORKSPACE_HINT_RE.test(effectiveCwd)) {
      return {
        action: 'deny',
        blocked: true,
        rule: 'worktree-rm-guard',
        reason:
          'Blocked: Windows MSYS `git worktree remove` follows pnpm NTFS junctions and corrupts the main workspace node_modules. Use `orca worktree rm --worktree path:<abs-path> --force --json` or `node C:/Users/user/ai-rules/factory/scripts/safe-worktree-rm.mjs <abs-path>` instead.'
      }
    }
  }

  // 4. Enforce dispatch-worker.mjs over raw `orca orchestration worker-start`
  for (const segment of splitCommandSegments(command)) {
    if (!ORCA_WORKER_START_RE.test(segment)) continue
    if (HELP_FLAG_RE.test(segment)) continue
    return {
      action: 'deny',
      blocked: true,
      rule: 'enforce-dispatch-worker',
      reason:
        'Blocked: direct `orca orchestration worker-start` is disabled. Use `node C:/Users/user/ai-rules/factory/scripts/dispatch-worker.mjs ...` so account balancing, model/effort routing, and metrics logging always run.'
    }
  }

  // 5. Mihomo / Clash Verge raw mutation guard (lazy-loads Clash detector only on match)
  if (!SAFE_CLASH_SCRIPT_RE.test(command)) {
    if (MIHOMO_CONFIGS_ENDPOINT_RE.test(command) && HTTP_MUTATE_RE.test(command)) {
      return {
        action: 'deny',
        blocked: true,
        rule: 'mihomo-raw-config-mutate',
        reason:
          'Blocked: raw PATCH/PUT to mihomo /configs can silently reset tun.enable=false and disconnect the host. Use `node C:/Users/user/ai-rules/factory/scripts/safe-clash-tun.mjs --stack mixed` or `--reload-file <path>` instead.'
      }
    }
    if (
      CLASH_CORE_DISK_FILE_RE.test(command) &&
      SHELL_WRITE_HINT_RE.test(command) &&
      !isBackupCopyOnly(command) &&
      (await isClashRunningFn())
    ) {
      return {
        action: 'deny',
        blocked: true,
        rule: 'clash-live-shell-overwrite',
        reason:
          'Blocked: clash-verge.exe is running; shell writes to config.yaml or verge.yaml will be overwritten on app exit. Quit Clash Verge first or edit via Clash Verge UI.'
      }
    }
  }

  return { action: 'allow', blocked: false }
}

async function main() {
  const { payload, ok } = readStdinPayload()
  if (!ok) return 0
  const verdict = await evaluatePreToolGuard(payload)
  return emitHookResponse(formatHookResponse(payload, verdict))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main()
}
