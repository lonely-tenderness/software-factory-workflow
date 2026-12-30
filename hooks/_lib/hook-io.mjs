import fs from 'node:fs'
import process from 'node:process'

export function isAntigravityHookPayload(payload) {
  return Boolean(
    payload &&
      typeof payload === 'object' &&
      (payload.toolCall || typeof payload.hookEventName === 'string')
  )
}

export function extractToolContext(payload) {
  if (typeof payload === 'string') {
    return { toolName: '', command: payload, targetPath: '' }
  }
  if (!payload || typeof payload !== 'object') {
    return { toolName: '', command: '', targetPath: '' }
  }
  const toolName = String(
    payload.toolCall?.name ?? payload.tool_name ?? payload.toolName ?? ''
  ).trim()
  const input =
    payload.toolCall?.args ?? payload.tool_input ?? payload.toolInput ?? payload.input ?? payload
  if (typeof input === 'string') {
    return { toolName, command: input, targetPath: '' }
  }
  let command = ''
  let targetPath = ''
  if (input && typeof input === 'object') {
    for (const candidate of [input.CommandLine, input.command, input.cmd]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        command = candidate
        break
      }
    }
    for (const candidate of [
      input.Path,
      input.path,
      input.file_path,
      input.filePath,
      input.TargetFile
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        targetPath = candidate
        break
      }
    }
  }
  return { toolName, command, targetPath }
}

export function extractCommandText(payload) {
  return extractToolContext(payload).command
}

export function formatHookResponse(payload, verdict) {
  const denied = Boolean(verdict?.action === 'deny' || verdict?.blocked)
  if (isAntigravityHookPayload(payload)) {
    if (denied) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ decision: 'deny', reason: verdict.reason })}\n`,
        stderr: ''
      }
    }
    if (verdict?.action === 'overwrite' && verdict?.overwriteCommand) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          decision: 'allow',
          overwrite: { CommandLine: verdict.overwriteCommand }
        })}\n`,
        stderr: ''
      }
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  if (denied) {
    return { exitCode: 2, stdout: '', stderr: `${verdict.reason}\n` }
  }
  return { exitCode: 0, stdout: '{}\n', stderr: '' }
}

export function readStdinPayload() {
  let raw = ''
  try {
    raw = fs.readFileSync(0, 'utf8')
  } catch {
    return { raw: '', payload: '', ok: false }
  }
  let payload = raw
  if (raw.trim().startsWith('{')) {
    try {
      payload = JSON.parse(raw)
    } catch {
      payload = raw
    }
  }
  return { raw, payload, ok: true }
}

export function emitHookResponse(response) {
  if (response.stdout) process.stdout.write(response.stdout)
  if (response.stderr) process.stderr.write(response.stderr)
  return response.exitCode
}
