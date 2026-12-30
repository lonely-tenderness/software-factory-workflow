import { execFileSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { resolveOrcaBin } from './dispatch-worker.mjs'
import { formatUnknownOptionError } from './cli-args.mjs'

const SAFE_WORKTREE_OPTIONS = ['--delete-branch', '--dry-run', '--help', '-h']

export function buildSafeWorktreeRmArgs(target, { force = true, deleteBranch = false } = {}) {
  const selector = /^(?:path:|name:|branch:|id:|identity:|folder:|issue:)/.test(target)
    ? target
    : `path:${path.resolve(target).replaceAll('\\', '/')}`
  const args = ['worktree', 'rm', '--worktree', selector]
  if (force) {
    args.push('--force')
  }
  if (deleteBranch) {
    args.push('--delete-branch')
  }
  args.push('--json')
  return args
}

function main(argv) {
  let dryRun = false
  let deleteBranch = false
  const positionals = []
  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--delete-branch') {
      deleteBranch = true
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node factory/scripts/safe-worktree-rm.mjs <path|selector> [--delete-branch] [--dry-run]\n'
      )
      return 0
    } else if (arg.startsWith('-')) {
      throw new Error(formatUnknownOptionError(arg, SAFE_WORKTREE_OPTIONS))
    } else {
      positionals.push(arg)
    }
  }
  if (positionals.length !== 1) {
    throw new Error('Expected exactly one worktree path or selector.')
  }
  const orcaBin = resolveOrcaBin()
  const args = buildSafeWorktreeRmArgs(positionals[0], { force: true, deleteBranch })
  if (dryRun) {
    process.stdout.write(`${JSON.stringify({ ok: true, dryRun: true, orcaBin, args }, null, 2)}\n`)
    return 0
  }
  const output = execFileSync(orcaBin, args, { encoding: 'utf8', windowsHide: true })
  process.stdout.write(`${output.trim()}\n`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`safe-worktree-rm: ${error?.message ?? String(error)}\n`)
    process.exitCode = 1
  }
}
