import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { evaluatePreToolGuard, formatHookResponse, splitCommandSegments } from './pre-tool-guard.mjs'

test('pre-tool-guard allows ordinary commands without invoking lazy Clash detector', async () => {
  let clashChecked = false
  const verdict = await evaluatePreToolGuard(
    { tool_name: 'Bash', tool_input: { command: 'git status && node -v' } },
    {
      isClashVergeRunning: () => {
        clashChecked = true
        return true
      }
    }
  )
  assert.equal(verdict.blocked, false)
  assert.equal(clashChecked, false)
})

test('pre-tool-guard blocks direct orca worker-start while allowing --help and dispatch-worker.mjs', async () => {
  const blocked = await evaluatePreToolGuard({
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'orca.exe orchestration worker-start --agent dsh --spec hi' }
    }
  })
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.rule, 'enforce-dispatch-worker')
  const agRes = formatHookResponse(
    { toolCall: { name: 'run_command' } },
    blocked
  )
  assert.equal(JSON.parse(agRes.stdout).decision, 'deny')

  const allowedHelp = await evaluatePreToolGuard({
    tool_name: 'Bash',
    tool_input: { command: 'orca orchestration worker-start --help' }
  })
  assert.equal(allowedHelp.blocked, false)

  const allowedWrapper = await evaluatePreToolGuard({
    tool_name: 'Bash',
    tool_input: { command: 'node C:/Users/user/ai-rules/factory/scripts/dispatch-worker.mjs --preset review' }
  })
  assert.equal(allowedWrapper.blocked, false)
  assert.deepEqual(splitCommandSegments('echo "a;b" && git status; ls'), ['echo "a;b"', 'git status', 'ls'])
})

test('pre-tool-guard blocks git worktree remove inside Orca workspaces only', async () => {
  const blocked = await evaluatePreToolGuard({
    tool_name: 'Bash',
    tool_input: { command: 'git worktree remove C:/Users/alice/.orca/workspaces/repo/wt-1' }
  })
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.rule, 'worktree-rm-guard')

  const allowedOther = await evaluatePreToolGuard(
    { tool_name: 'Bash', tool_input: { command: 'git worktree remove D:/Projects/demo-wt' } },
    { cwd: 'D:/Projects/demo' }
  )
  assert.equal(allowedOther.blocked, false)
})

test('pre-tool-guard enforces invoke_subagent allowlist (image-generator or env override)', async () => {
  const blocked = await evaluatePreToolGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } },
    { env: {} }
  )
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.rule, 'invoke-subagent-guard')

  const allowedImg = await evaluatePreToolGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } },
    { env: {} }
  )
  assert.equal(allowedImg.blocked, false)

  const allowedEnv = await evaluatePreToolGuard(
    { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self' } } },
    { env: { ORCA_ALLOW_INVOKE_SUBAGENT: '1' } }
  )
  assert.equal(allowedEnv.blocked, false)
})

test('pre-tool-guard guards mihomo raw PATCH and live Clash Verge config edits while allowing backups', async () => {
  const blockedApi = await evaluatePreToolGuard({
    tool_name: 'Bash',
    tool_input: { command: 'curl -X PATCH http://127.0.0.1:9097/configs -d "{}"' }
  })
  assert.equal(blockedApi.blocked, true)
  assert.equal(blockedApi.rule, 'mihomo-raw-config-mutate')

  const allowedSafeScript = await evaluatePreToolGuard({
    tool_name: 'Bash',
    tool_input: { command: 'node C:/Users/user/ai-rules/factory/scripts/safe-clash-tun.mjs --stack mixed' }
  })
  assert.equal(allowedSafeScript.blocked, false)

  const blockedEdit = await evaluatePreToolGuard(
    {
      tool_name: 'edit_file',
      tool_input: { Path: 'C:/Users/alice/AppData/Roaming/io.github.clash-verge-rev.clash-verge-rev/config.yaml' }
    },
    { isClashVergeRunning: () => true }
  )
  assert.equal(blockedEdit.blocked, true)
  assert.equal(blockedEdit.rule, 'clash-live-disk-overwrite')

  const allowedBackup = await evaluatePreToolGuard(
    {
      tool_name: 'Bash',
      tool_input: {
        command: 'cp C:/Users/alice/AppData/Roaming/io.github.clash-verge-rev.clash-verge-rev/config.yaml C:/Users/alice/AppData/Roaming/io.github.clash-verge-rev.clash-verge-rev/backups/config.bak'
      }
    },
    { isClashVergeRunning: () => true }
  )
  assert.equal(allowedBackup.blocked, false)
})

test('pre-tool-guard CLI handles stdin end-to-end for allow and deny', () => {
  const script = path.join(import.meta.dirname, 'pre-tool-guard.mjs')
  const okOut = execFileSync(process.execPath, [script], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }),
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(okOut.trim(), '{}')

  const agDenyOut = execFileSync(process.execPath, [script], {
    input: JSON.stringify({
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } }
    }),
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(JSON.parse(agDenyOut).decision, 'deny')
})
