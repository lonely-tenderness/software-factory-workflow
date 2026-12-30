import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { buildSafeWorktreeRmArgs } from './safe-worktree-rm.mjs'

test('buildSafeWorktreeRmArgs wraps bare path into path: selector with --force and --json', () => {
  const input = 'C:\\Users\\user\\orca\\workspaces\\orca\\demo'
  const expectedPath = path.resolve(input).replaceAll('\\', '/')
  const args = buildSafeWorktreeRmArgs(input)
  assert.deepEqual(args, [
    'worktree',
    'rm',
    '--worktree',
    `path:${expectedPath}`,
    '--force',
    '--json'
  ])
})

test('buildSafeWorktreeRmArgs preserves explicit selector and optional flags', () => {
  const args = buildSafeWorktreeRmArgs('name:demo', { force: false, deleteBranch: true })
  assert.deepEqual(args, ['worktree', 'rm', '--worktree', 'name:demo', '--delete-branch', '--json'])
})
