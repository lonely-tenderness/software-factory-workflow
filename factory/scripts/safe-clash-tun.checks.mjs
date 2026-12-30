import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildSafeTunPatch,
  isSafeTunPostState,
  safePatchTun,
  safeReloadPayload,
  validateReloadYaml
} from './safe-clash-tun.mjs'

function startMockMihomo(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => handler(req, res, body))
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, host: '127.0.0.1', port: addr.port })
    })
  })
}

test('buildSafeTunPatch preserves all existing fields and forces enable=true', () => {
  const current = {
    enable: true,
    stack: 'gVisor',
    'auto-route': true,
    'strict-route': false,
    'auto-detect-interface': true,
    'dns-hijack': ['any:53'],
    mtu: 1400
  }
  const patched = buildSafeTunPatch(current, { stack: 'Mixed' })
  assert.equal(patched.enable, true)
  assert.equal(patched.stack, 'mixed')
  assert.equal(patched['auto-route'], true)
  assert.equal(patched.mtu, 1400)
  assert.deepEqual(patched['dns-hijack'], ['any:53'])
})

test('buildSafeTunPatch rejects invalid stack and refuses silent disable', () => {
  const current = { enable: true, stack: 'mixed', mtu: 1400 }
  assert.throws(() => buildSafeTunPatch(current, { stack: 'bogus' }), /Invalid tun\.stack/)
  const kept = buildSafeTunPatch(current, { enable: false })
  assert.equal(kept.enable, true)
  assert.throws(
    () => buildSafeTunPatch({ enable: false, stack: 'mixed', mtu: 1400 }, { stack: 'mixed' }),
    /Refused to patch tun with enable=false/
  )
})

test('validateReloadYaml rejects disabled or missing tun and accepts valid yaml', () => {
  assert.equal(validateReloadYaml('mode: rule\n').ok, false)
  assert.equal(
    validateReloadYaml('mode: rule\ntun:\n  enable: false\n  stack: mixed\n').ok,
    false
  )
  assert.equal(
    validateReloadYaml('mode: rule\ntun:\n  enable: true\n  stack: mixed\n  mtu: 1400\n').ok,
    true
  )
})

test('safePatchTun verifies live state and succeeds on healthy mock mihomo', async () => {
  let state = {
    mode: 'rule',
    tun: {
      enable: true,
      stack: 'gVisor',
      'auto-route': true,
      'strict-route': false,
      'auto-detect-interface': true,
      'dns-hijack': ['any:53'],
      mtu: 1400
    }
  }
  const seenPatches = []
  const { server, host, port } = await startMockMihomo((req, res, body) => {
    if (req.method === 'GET' && req.url === '/configs') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(state))
      return
    }
    if (req.method === 'PATCH' && req.url === '/configs') {
      const parsed = JSON.parse(body)
      seenPatches.push(parsed)
      state.tun = { ...state.tun, ...parsed.tun }
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const out = await safePatchTun(
      { host, port, secret: 'mock-secret' },
      { stack: 'mixed', mtu: 1400 },
      { verifyDelayMs: 0 }
    )
    assert.equal(seenPatches.length, 1)
    assert.equal(seenPatches[0].tun.enable, true)
    assert.equal(seenPatches[0].tun.stack, 'mixed')
    assert.equal(out.after.enable, true)
    assert.equal(out.after.stack, 'mixed')
  } finally {
    server.close()
  }
})

test('safePatchTun auto-rolls back when post-check detects tun.enable flipped false', async () => {
  let patchCount = 0
  let state = {
    mode: 'rule',
    tun: {
      enable: true,
      stack: 'gVisor',
      'auto-route': true,
      'strict-route': false,
      'auto-detect-interface': true,
      'dns-hijack': ['any:53'],
      mtu: 1400
    }
  }
  const { server, host, port } = await startMockMihomo((req, res, body) => {
    if (req.method === 'GET' && req.url === '/configs') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(state))
      return
    }
    if (req.method === 'PATCH' && req.url === '/configs') {
      patchCount++
      const parsed = JSON.parse(body)
      if (patchCount === 1) {
        // Simulate broken core turning off TUN despite patch
        state.tun = { ...state.tun, ...parsed.tun, enable: false }
      } else {
        // Rollback patch restores previous snapshot
        state.tun = { ...state.tun, ...parsed.tun }
      }
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    await assert.rejects(
      () =>
        safePatchTun(
          { host, port, secret: 'mock-secret' },
          { stack: 'mixed' },
          { verifyDelayMs: 0 }
        ),
      /Auto-rollback=succeeded/
    )
    assert.equal(patchCount, 2)
    assert.equal(state.tun.enable, true)
    assert.equal(state.tun.stack, 'gvisor')
  } finally {
    server.close()
  }
})

test('safeReloadPayload validates YAML and verifies live tun after PUT reload', async () => {
  const tmpFile = path.join(os.tmpdir(), `safe-clash-tun-test-${Date.now()}.yaml`)
  fs.writeFileSync(tmpFile, 'mode: rule\ntun:\n  enable: true\n  stack: mixed\n  mtu: 1400\n', 'utf8')
  const state = { mode: 'rule', tun: { enable: true, stack: 'Mixed', mtu: 1400 } }
  const { server, host, port } = await startMockMihomo((req, res) => {
    if (req.method === 'PUT' && req.url === '/configs?force=true') {
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'GET' && req.url === '/configs') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(state))
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const out = await safeReloadPayload({ host, port, secret: 's' }, tmpFile, { verifyDelayMs: 0 })
    assert.equal(out.enable, true)
    assert.equal(out.stack, 'Mixed')
    assert.equal(isSafeTunPostState(out, { stack: 'mixed', mtu: 1400 }).ok, true)
  } finally {
    server.close()
    fs.rmSync(tmpFile, { force: true })
  }
})
