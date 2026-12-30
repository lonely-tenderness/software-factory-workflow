import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const VALID_STACKS = new Set(['mixed', 'system', 'gvisor'])
const DEFAULT_CV_DIR = path.join(
  process.env.APPDATA || '',
  'io.github.clash-verge-rev.clash-verge-rev'
)

export function readControllerConfig(cvDir = DEFAULT_CV_DIR) {
  const cfgPath = path.join(cvDir, 'config.yaml')
  let controller = '127.0.0.1:9097'
  let secret = ''
  if (fs.existsSync(cfgPath)) {
    const raw = fs.readFileSync(cfgPath, 'utf8')
    const mCtrl = raw.match(/^\s*external-controller:\s*([^\r\n]+)/m)
    if (mCtrl) controller = mCtrl[1].trim().replace(/^['"]|['"]$/g, '')
    const mSec = raw.match(/^\s*secret:\s*([^\r\n]+)/m)
    if (mSec) secret = mSec[1].trim().replace(/^['"]|['"]$/g, '')
  }
  const [host, portStr] = controller.split(':')
  return {
    host: host || '127.0.0.1',
    port: Number(portStr) || 9097,
    secret
  }
}

export function isClashVergeRunningWindows() {
  if (process.platform !== 'win32') return false
  const res = spawnSync('tasklist', ['/FI', 'IMAGENAME eq clash-verge.exe', '/NH'], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true
  })
  return typeof res.stdout === 'string' && /clash-verge\.exe/i.test(res.stdout)
}

export function buildSafeTunPatch(currentTun, updates = {}, options = {}) {
  if (!currentTun || typeof currentTun !== 'object') {
    throw new Error('Missing current tun object from mihomo GET /configs.')
  }
  const { allowDisableTun = false } = options
  const next = {
    enable: currentTun.enable !== undefined ? Boolean(currentTun.enable) : true,
    stack: currentTun.stack ? String(currentTun.stack).toLowerCase() : 'mixed',
    'auto-route':
      currentTun['auto-route'] !== undefined ? Boolean(currentTun['auto-route']) : true,
    'strict-route':
      currentTun['strict-route'] !== undefined ? Boolean(currentTun['strict-route']) : false,
    'auto-detect-interface':
      currentTun['auto-detect-interface'] !== undefined
        ? Boolean(currentTun['auto-detect-interface'])
        : true,
    'dns-hijack': Array.isArray(currentTun['dns-hijack'])
      ? currentTun['dns-hijack'].slice()
      : ['any:53'],
    mtu: Number(currentTun.mtu) || 1400
  }

  if (updates.stack !== undefined) {
    const normalized = String(updates.stack).trim().toLowerCase()
    if (!VALID_STACKS.has(normalized)) {
      throw new Error(`Invalid tun.stack "${updates.stack}". Allowed: mixed, system, gvisor.`)
    }
    next.stack = normalized
  }
  if (updates.mtu !== undefined) {
    const mtu = Number(updates.mtu)
    if (!Number.isInteger(mtu) || mtu < 576 || mtu > 9000) {
      throw new Error(`Invalid tun.mtu "${updates.mtu}". Allowed integer range: 576..9000.`)
    }
    next.mtu = mtu
  }
  if (updates.enable !== undefined) {
    next.enable = Boolean(updates.enable)
  }

  // Hard invariant: never silently turn off an active TUN interface unless explicitly requested.
  if (!allowDisableTun && currentTun.enable !== false) {
    next.enable = true
  }
  if (!allowDisableTun && next.enable !== true) {
    throw new Error('Refused to patch tun with enable=false without --allow-disable-tun.')
  }
  return next
}

export function validateReloadYaml(yamlText, options = {}) {
  const { allowDisableTun = false } = options
  if (typeof yamlText !== 'string' || yamlText.trim().length < 20) {
    return { ok: false, reason: 'Reload YAML is empty or too short.' }
  }
  const tunMatch = yamlText.match(/^tun:\s*\r?\n((?:[ \t]+.*\r?\n?)*)/m)
  if (!tunMatch) {
    return { ok: false, reason: 'Reload YAML is missing top-level tun section.' }
  }
  const tunBlock = tunMatch[1]
  if (!allowDisableTun && /^\s*enable:\s*false\b/im.test(tunBlock)) {
    return {
      ok: false,
      reason: 'Reload YAML has tun.enable: false; pass --allow-disable-tun to override.'
    }
  }
  if (!allowDisableTun && !/^\s*enable:\s*true\b/im.test(tunBlock)) {
    return {
      ok: false,
      reason: 'Reload YAML must explicitly set tun.enable: true.'
    }
  }
  return { ok: true }
}

export function isSafeTunPostState(liveTun, expected = {}, options = {}) {
  const { allowDisableTun = false } = options
  if (!liveTun || typeof liveTun !== 'object') {
    return { ok: false, reason: 'Live config response missing tun object.' }
  }
  if (!allowDisableTun && liveTun.enable !== true) {
    return { ok: false, reason: `Post-check failed: live tun.enable=${String(liveTun.enable)}.` }
  }
  if (expected.stack) {
    const liveStack = String(liveTun.stack || '').toLowerCase()
    if (liveStack !== String(expected.stack).toLowerCase()) {
      return {
        ok: false,
        reason: `Post-check failed: expected tun.stack=${expected.stack}, got ${liveTun.stack}.`
      }
    }
  }
  if (expected.mtu !== undefined && Number(liveTun.mtu) !== Number(expected.mtu)) {
    return {
      ok: false,
      reason: `Post-check failed: expected tun.mtu=${expected.mtu}, got ${liveTun.mtu}.`
    }
  }
  return { ok: true }
}

export function mihomoRequest({ host, port, secret, method, reqPath, bodyObj, timeoutMs = 6000 }) {
  return new Promise((resolve, reject) => {
    const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : null
    const headers = {}
    if (secret) headers.Authorization = `Bearer ${secret}`
    if (bodyStr !== null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(bodyStr)
    }
    const req = http.request({ host, port, path: reqPath, method, headers, timeout: timeoutMs }, (res) => {
      let data = ''
      res.on('data', (chunk) => {
        data += chunk
      })
      res.on('end', () => {
        resolve({ status: res.statusCode || 0, body: data })
      })
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error(`mihomo API timeout (${method} ${reqPath})`))
    })
    if (bodyStr !== null) req.write(bodyStr)
    req.end()
  })
}

function sanitizeApiErrorBody(body) {
  const compact = String(body || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/(secret|password|uuid|token)\s*[:=]\s*["']?[^"',\s}]+["']?/gi, '$1=[REDACTED]')
    .trim()
  return compact.length > 120 ? `${compact.slice(0, 120)}...` : compact
}

export async function safePatchTun(conn, updates, options = {}) {
  const { allowDisableTun = false, verifyDelayMs = 400 } = options
  const beforeRes = await mihomoRequest({ ...conn, method: 'GET', reqPath: '/configs' })
  if (beforeRes.status !== 200) {
    throw new Error(`GET /configs failed with HTTP ${beforeRes.status}.`)
  }
  const beforeCfg = JSON.parse(beforeRes.body)
  const snapshotTun = buildSafeTunPatch(beforeCfg.tun, {}, { allowDisableTun: true })
  const desiredTun = buildSafeTunPatch(beforeCfg.tun, updates, { allowDisableTun })

  const patchRes = await mihomoRequest({
    ...conn,
    method: 'PATCH',
    reqPath: '/configs',
    bodyObj: { tun: desiredTun }
  })
  if (patchRes.status !== 204 && patchRes.status !== 200) {
    throw new Error(
      `PATCH /configs failed with HTTP ${patchRes.status}: ${sanitizeApiErrorBody(patchRes.body)}`
    )
  }

  if (verifyDelayMs > 0) {
    await new Promise((r) => setTimeout(r, verifyDelayMs))
  }

  const afterRes = await mihomoRequest({ ...conn, method: 'GET', reqPath: '/configs' })
  if (afterRes.status !== 200) {
    throw new Error(`Post-check GET /configs failed with HTTP ${afterRes.status}.`)
  }
  const afterCfg = JSON.parse(afterRes.body)
  const check = isSafeTunPostState(afterCfg.tun, updates, { allowDisableTun })
  if (!check.ok) {
    // Auto-rollback to previous known-good TUN snapshot so host never stays offline.
    let rollbackOk = false
    try {
      const rbRes = await mihomoRequest({
        ...conn,
        method: 'PATCH',
        reqPath: '/configs',
        bodyObj: { tun: snapshotTun }
      })
      rollbackOk = rbRes.status === 204 || rbRes.status === 200
    } catch {
      rollbackOk = false
    }
    const err = new Error(`${check.reason} Auto-rollback=${rollbackOk ? 'succeeded' : 'failed'}.`)
    err.rollbackOk = rollbackOk
    throw err
  }

  return {
    before: { enable: beforeCfg.tun.enable, stack: beforeCfg.tun.stack, mtu: beforeCfg.tun.mtu },
    after: { enable: afterCfg.tun.enable, stack: afterCfg.tun.stack, mtu: afterCfg.tun.mtu }
  }
}

export async function safeReloadPayload(conn, yamlPath, options = {}) {
  const { allowDisableTun = false, verifyDelayMs = 400 } = options
  const yamlText = fs.readFileSync(yamlPath, 'utf8')
  const validation = validateReloadYaml(yamlText, { allowDisableTun })
  if (!validation.ok) {
    throw new Error(validation.reason)
  }

  const reloadRes = await mihomoRequest({
    ...conn,
    method: 'PUT',
    reqPath: '/configs?force=true',
    bodyObj: { payload: yamlText },
    timeoutMs: 10000
  })
  if (reloadRes.status !== 204 && reloadRes.status !== 200) {
    throw new Error(
      `PUT /configs?force=true failed with HTTP ${reloadRes.status}: ${sanitizeApiErrorBody(reloadRes.body)}`
    )
  }

  if (verifyDelayMs > 0) {
    await new Promise((r) => setTimeout(r, verifyDelayMs))
  }

  const afterRes = await mihomoRequest({ ...conn, method: 'GET', reqPath: '/configs' })
  if (afterRes.status !== 200) {
    throw new Error(`Post-reload GET /configs failed with HTTP ${afterRes.status}.`)
  }
  const afterCfg = JSON.parse(afterRes.body)
  const check = isSafeTunPostState(afterCfg.tun, {}, { allowDisableTun })
  if (!check.ok) {
    throw new Error(check.reason)
  }
  return {
    enable: afterCfg.tun.enable,
    stack: afterCfg.tun.stack,
    mtu: afterCfg.tun.mtu,
    mode: afterCfg.mode
  }
}

function parseCliArgs(argv) {
  const args = {
    status: false,
    checkDiskWritable: false,
    allowDisableTun: false,
    stack: undefined,
    mtu: undefined,
    reloadFile: undefined,
    help: false
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--status') args.status = true
    else if (a === '--check-disk-writable') args.checkDiskWritable = true
    else if (a === '--allow-disable-tun') args.allowDisableTun = true
    else if (a === '--help' || a === '-h') args.help = true
    else if (a === '--stack' && argv[i + 1]) args.stack = argv[++i]
    else if (a === '--mtu' && argv[i + 1]) args.mtu = Number(argv[++i])
    else if (a === '--reload-file' && argv[i + 1]) args.reloadFile = argv[++i]
    else throw new Error(`Unknown or incomplete argument: ${a}`)
  }
  return args
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node factory/scripts/safe-clash-tun.mjs [options]',
      '',
      '  --status                 Read-only inspect live mihomo TUN state and clash-verge process',
      '  --check-disk-writable    Exit 0 only when clash-verge.exe is NOT running (safe to edit config.yaml/verge.yaml)',
      '  --stack <mixed|system|gvisor>  Safely patch live tun.stack while preserving full tun object & enable=true',
      '  --mtu <int>              Optional tun.mtu update (576..9000) combined with safe TUN patch',
      '  --reload-file <path>     Validate YAML has tun.enable: true, reload via payload API, and verify live TUN',
      '  --allow-disable-tun      Explicitly permit disabling TUN (default refuses enable=false)'
    ].join('\n') + '\n'
  )
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.help || (!args.status && !args.checkDiskWritable && !args.stack && args.mtu === undefined && !args.reloadFile)) {
    printHelp()
    return 0
  }

  const running = isClashVergeRunningWindows()

  if (args.checkDiskWritable) {
    if (running) {
      process.stderr.write(
        'Blocked: clash-verge.exe is running. Editing config.yaml or verge.yaml on disk will be overwritten on app exit. Change it in the Clash Verge UI or quit Clash Verge first.\n'
      )
      return 2
    }
    process.stdout.write(JSON.stringify({ ok: true, clashVergeRunning: false, diskWritable: true }) + '\n')
    return 0
  }

  const conn = readControllerConfig()

  if (args.status) {
    const res = await mihomoRequest({ ...conn, method: 'GET', reqPath: '/configs' })
    if (res.status !== 200) {
      process.stderr.write(`Failed to query mihomo API (HTTP ${res.status}).\n`)
      return 1
    }
    const live = JSON.parse(res.body)
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          controller: `${conn.host}:${conn.port}`,
          clashVergeRunning: running,
          mode: live.mode,
          tun: {
            enable: Boolean(live.tun?.enable),
            stack: live.tun?.stack || '',
            mtu: live.tun?.mtu || 0,
            autoRoute: Boolean(live.tun?.['auto-route'])
          }
        },
        null,
        2
      ) + '\n'
    )
    return 0
  }

  if (args.reloadFile) {
    const result = await safeReloadPayload(conn, args.reloadFile, {
      allowDisableTun: args.allowDisableTun
    })
    process.stdout.write(JSON.stringify({ ok: true, action: 'reload', live: result }) + '\n')
    return 0
  }

  const updates = {}
  if (args.stack !== undefined) updates.stack = args.stack
  if (args.mtu !== undefined) updates.mtu = args.mtu
  const result = await safePatchTun(conn, updates, { allowDisableTun: args.allowDisableTun })
  process.stdout.write(JSON.stringify({ ok: true, action: 'patch-tun', ...result }) + '\n')
  return 0
}

const isEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isEntry) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`)
      process.exit(1)
    })
}
