// `node --test factory/scripts/select-account.checks.mjs` 使用的原生单测。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import {
  extractAgentAccounts,
  parseCliArgs,
  pickBestAccount,
  withFileLock
} from './select-account.mjs'

function codexPayload() {
  return {
    ok: true,
    result: {
      codex: {
        accounts: [
          { id: 'acc-free', email: 'free@example.com', workspaceLabel: 'Personal (Free)' },
          {
            id: 'acc-plus-busy',
            email: 'plus-busy@example.com',
            workspaceLabel: 'Personal (Plus)'
          },
          { id: 'acc-plus-idle', email: 'plus-idle@example.com', workspaceLabel: 'Personal (Plus)' }
        ],
        activeAccountId: 'acc-plus-busy'
      },
      rateLimits: {
        codex: {
          planType: 'plus',
          status: 'ok',
          session: { usedPercent: 70 },
          weekly: { usedPercent: 60 }
        },
        inactiveCodexAccounts: [
          {
            accountId: 'acc-free',
            rateLimits: {
              planType: 'free',
              status: 'ok',
              session: { usedPercent: 1 },
              weekly: { usedPercent: 1 }
            }
          },
          {
            accountId: 'acc-plus-idle',
            rateLimits: {
              planType: 'plus',
              status: 'ok',
              session: { usedPercent: 10 },
              weekly: { usedPercent: 5 }
            }
          },
          {
            accountId: 'codex-system-default',
            rateLimits: { status: 'unavailable', session: null, weekly: null }
          }
        ]
      }
    }
  }
}

function antigravityPayload() {
  return {
    ok: true,
    result: {
      rateLimits: {
        antigravityAccounts: [
          {
            accountId: 'anti-a',
            email: 'a@example.com',
            active: true,
            rateLimits: {
              status: 'ok',
              session: { usedPercent: 60 },
              weekly: { usedPercent: 70 },
              buckets: [
                { id: 'gemini-5h', usedPercent: 60 },
                { id: 'gemini-weekly', usedPercent: 70 },
                { id: '3p-5h', usedPercent: 2 },
                { id: '3p-weekly', usedPercent: 3 }
              ]
            }
          },
          {
            accountId: 'anti-b',
            email: 'b@example.com',
            active: false,
            rateLimits: {
              status: 'ok',
              session: { usedPercent: 20 },
              weekly: { usedPercent: 50 },
              buckets: [
                { id: 'gemini-5h', usedPercent: 20 },
                { id: 'gemini-weekly', usedPercent: 50 },
                { id: '3p-5h', usedPercent: 88 },
                { id: '3p-weekly', usedPercent: 92 }
              ]
            }
          },
          {
            accountId: 'anti-c',
            email: 'c@example.com',
            active: false,
            rateLimits: null
          }
        ]
      }
    }
  }
}

describe('extractAgentAccounts for codex', () => {
  it('normalizes active and inactive accounts and skips the system default', () => {
    const candidates = extractAgentAccounts(codexPayload(), 'codex')
    assert.deepEqual(
      candidates.map((candidate) => candidate.id),
      ['acc-free', 'acc-plus-busy', 'acc-plus-idle']
    )

    const active = candidates.find((candidate) => candidate.id === 'acc-plus-busy')
    assert.equal(active.active, true)
    assert.equal(active.isPlus, true)
    assert.equal(active.planType, 'plus')
    assert.equal(active.sessionUsedPercent, 70)
    assert.equal(active.weeklyUsedPercent, 60)
    assert.equal(active.usageKnown, true)

    const free = candidates.find((candidate) => candidate.id === 'acc-free')
    assert.equal(free.active, false)
    assert.equal(free.isPlus, false)
    assert.equal(free.planType, 'free')
    assert.equal(free.sessionUsedPercent, 1)
    assert.equal(free.weeklyUsedPercent, 1)
  })

  it('accepts the result object directly', () => {
    const payload = codexPayload()
    const fromResult = extractAgentAccounts(payload.result, 'codex')
    assert.equal(fromResult.length, 3)
  })

  it('marks missing rate limits as unknown usage', () => {
    const payload = codexPayload()
    delete payload.result.rateLimits.inactiveCodexAccounts
    const free = extractAgentAccounts(payload, 'codex').find(
      (candidate) => candidate.id === 'acc-free'
    )
    assert.equal(free.usageKnown, false)
    assert.equal(free.sessionUsedPercent, null)
    assert.equal(free.weeklyUsedPercent, null)
    assert.equal(free.status, 'unknown')
    assert.equal(free.isPlus, false)
  })
})

function antigravityAllOverPayload() {
  const payload = antigravityPayload()
  payload.result.rateLimits.antigravityAccounts =
    payload.result.rateLimits.antigravityAccounts.slice(0, 2)
  for (const entry of payload.result.rateLimits.antigravityAccounts) {
    entry.rateLimits.buckets = [
      { id: 'gemini-5h', usedPercent: 90 },
      { id: 'gemini-weekly', usedPercent: 91 },
      { id: '3p-5h', usedPercent: 92 },
      { id: '3p-weekly', usedPercent: 93 }
    ]
  }
  return payload
}

describe('extractAgentAccounts for antigravity', () => {
  it('prefers the gemini bucket when bucket is gemini', () => {
    const candidates = extractAgentAccounts(antigravityPayload(), 'antigravity')
    const a = candidates.find((candidate) => candidate.id === 'anti-a')
    assert.equal(a.sessionUsedPercent, 60)
    assert.equal(a.weeklyUsedPercent, 70)
    assert.equal(a.active, true)
    assert.equal(a.usageKnown, true)

    const b = candidates.find((candidate) => candidate.id === 'anti-b')
    assert.equal(b.sessionUsedPercent, 20)
    assert.equal(b.weeklyUsedPercent, 50)
  })

  it('prefers the 3p bucket when bucket is 3p', () => {
    const candidates = extractAgentAccounts(antigravityPayload(), 'antigravity', { bucket: '3p' })
    const a = candidates.find((candidate) => candidate.id === 'anti-a')
    assert.equal(a.sessionUsedPercent, 2)
    assert.equal(a.weeklyUsedPercent, 3)

    const b = candidates.find((candidate) => candidate.id === 'anti-b')
    assert.equal(b.sessionUsedPercent, 88)
    assert.equal(b.weeklyUsedPercent, 92)
  })

  it('treats null rate limits as 0 percent with unknown usage', () => {
    const candidates = extractAgentAccounts(antigravityPayload(), 'antigravity')
    const c = candidates.find((candidate) => candidate.id === 'anti-c')
    assert.equal(c.sessionUsedPercent, 0)
    assert.equal(c.weeklyUsedPercent, 0)
    assert.equal(c.usageKnown, false)
    assert.equal(c.status, 'unknown')
  })

  it('falls back to session and weekly when the bucket is missing', () => {
    const payload = antigravityPayload()
    payload.result.rateLimits.antigravityAccounts[1].rateLimits.buckets = [
      { id: 'gemini-weekly', usedPercent: 12 }
    ]
    payload.result.rateLimits.antigravityAccounts[1].rateLimits.session = null
    payload.result.rateLimits.antigravityAccounts[1].rateLimits.weekly = { usedPercent: 73 }
    const b = extractAgentAccounts(payload, 'antigravity', { bucket: '3p' }).find(
      (candidate) => candidate.id === 'anti-b'
    )
    assert.equal(b.sessionUsedPercent, null)
    assert.equal(b.weeklyUsedPercent, 73)
  })

  it('rejects unsupported agent and bucket values', () => {
    assert.throws(() => extractAgentAccounts(antigravityPayload(), 'claude'), /Unsupported agent/)
    assert.throws(
      () => extractAgentAccounts(antigravityPayload(), 'antigravity', { bucket: 'gpt' }),
      /Unsupported bucket/
    )
  })
})

describe('pickBestAccount', () => {
  it('prefers the Plus pool when preferPlus is on', () => {
    const candidates = extractAgentAccounts(codexPayload(), 'codex')
    const result = pickBestAccount(candidates)
    assert.equal(result.ok, true)
    assert.equal(result.selected.id, 'acc-plus-idle')
    assert.equal(result.alreadyActive, false)
    assert.equal(result.candidates.length, 3)
  })

  it('picks the idlest Plus account even when a Free account is idler', () => {
    const candidates = extractAgentAccounts(codexPayload(), 'codex')
    const result = pickBestAccount(candidates, { preferPlus: false })
    assert.equal(result.selected.id, 'acc-free')
  })

  it('falls back to Free when every Plus account is over the threshold', () => {
    const payload = codexPayload()
    payload.result.rateLimits.codex.session.usedPercent = 90
    payload.result.rateLimits.inactiveCodexAccounts[1].rateLimits.weekly.usedPercent = 88
    const result = pickBestAccount(extractAgentAccounts(payload, 'codex'))
    assert.equal(result.ok, true)
    assert.equal(result.selected.id, 'acc-free')
    assert.equal(result.selected.isPlus, false)
  })

  it('avoids accounts at or above the 85 percent threshold', () => {
    const payload = codexPayload()
    payload.result.rateLimits.codex.session.usedPercent = 85
    payload.result.rateLimits.inactiveCodexAccounts[1].rateLimits.weekly.usedPercent = 84
    const candidates = extractAgentAccounts(payload, 'codex')
    const result = pickBestAccount(candidates)
    assert.equal(result.selected.id, 'acc-plus-idle')

    payload.result.rateLimits.inactiveCodexAccounts[1].rateLimits.weekly.usedPercent = 85
    const stricter = pickBestAccount(extractAgentAccounts(payload, 'codex'))
    assert.equal(stricter.selected.id, 'acc-free')
  })

  it('honours a custom maxUsedPercent', () => {
    const candidates = extractAgentAccounts(codexPayload(), 'codex')
    const result = pickBestAccount(candidates, { maxUsedPercent: 50 })
    assert.equal(result.ok, true)
    assert.equal(result.selected.id, 'acc-plus-idle')
    assert.equal(pickBestAccount(candidates, { maxUsedPercent: 5 }).selected.id, 'acc-free')
  })

  it('returns no_eligible_account when every account is over the threshold', () => {
    const candidates = extractAgentAccounts(antigravityAllOverPayload(), 'antigravity')
    const result = pickBestAccount(candidates)
    assert.equal(result.ok, false)
    assert.equal(result.error, 'no_eligible_account')
    assert.equal(result.candidates.length, 2)
    assert.equal(result.selected, undefined)
  })

  it('drops unavailable accounts', () => {
    const candidates = [
      {
        id: 'a',
        status: 'unavailable',
        sessionUsedPercent: 0,
        weeklyUsedPercent: 0,
        usageKnown: false
      },
      { id: 'b', status: 'ok', sessionUsedPercent: 10, weeklyUsedPercent: 10, usageKnown: true }
    ]
    assert.equal(pickBestAccount(candidates).selected.id, 'b')
    assert.equal(pickBestAccount([candidates[0]]).ok, false)
  })

  it('prefers confirmed 0 percent accounts over unknown usage at the same 0 percent', () => {
    const candidates = [
      {
        id: 'a-unknown',
        status: 'ok',
        sessionUsedPercent: 0,
        weeklyUsedPercent: 0,
        usageKnown: false
      },
      { id: 'b-known', status: 'ok', sessionUsedPercent: 0, weeklyUsedPercent: 0, usageKnown: true }
    ]
    assert.equal(pickBestAccount(candidates).selected.id, 'b-known')
    assert.equal(pickBestAccount(candidates, { preferPlus: false }).selected.id, 'b-known')
  })

  it('breaks full ties by ascending id', () => {
    const candidates = [
      { id: 'zzz', status: 'ok', sessionUsedPercent: 0, weeklyUsedPercent: 0, usageKnown: true },
      { id: 'aaa', status: 'ok', sessionUsedPercent: 0, weeklyUsedPercent: 0, usageKnown: true }
    ]
    assert.equal(pickBestAccount(candidates).selected.id, 'aaa')
  })

  it('reports alreadyActive when the idlest account is the active one', () => {
    const payload = codexPayload()
    payload.result.rateLimits.inactiveCodexAccounts[1].rateLimits.session.usedPercent = 99
    payload.result.rateLimits.inactiveCodexAccounts[1].rateLimits.weekly.usedPercent = 99
    const result = pickBestAccount(extractAgentAccounts(payload, 'codex'))
    assert.equal(result.selected.id, 'acc-plus-busy')
    assert.equal(result.alreadyActive, true)
  })

  it('picks a different winner for the gemini bucket than for the 3p bucket', () => {
    const knownOnly = (bucket) =>
      extractAgentAccounts(antigravityPayload(), 'antigravity', { bucket }).filter(
        (candidate) => candidate.usageKnown
      )

    const gemini = pickBestAccount(knownOnly('gemini'))
    assert.equal(gemini.ok, true)
    assert.equal(gemini.selected.id, 'anti-b')
    assert.equal(gemini.alreadyActive, false)

    const thirdParty = pickBestAccount(knownOnly('3p'))
    assert.equal(thirdParty.ok, true)
    assert.equal(thirdParty.selected.id, 'anti-a')
    assert.equal(thirdParty.alreadyActive, true)
  })

  it('ranks an unknown-usage account at 0 percent ahead of busier accounts', () => {
    const gemini = pickBestAccount(extractAgentAccounts(antigravityPayload(), 'antigravity'))
    assert.equal(gemini.selected.id, 'anti-c')
    assert.equal(gemini.selected.usageKnown, false)
  })

  it('returns no_eligible_account for an empty candidate list', () => {
    const result = pickBestAccount([])
    assert.equal(result.ok, false)
    assert.equal(result.error, 'no_eligible_account')
  })
})

describe('parseCliArgs', () => {
  it('applies defaults', () => {
    const options = parseCliArgs(['--agent', 'codex'])
    assert.equal(options.agent, 'codex')
    assert.equal(options.bucket, 'gemini')
    assert.equal(options.maxUsedPercent, 85)
    assert.equal(options.preferPlus, true)
    assert.equal(options.dryRun, false)
    assert.equal(options.json, false)
    assert.equal(options.help, false)
    assert.equal(options.lockFile, path.join(os.tmpdir(), 'orca-factory-account-select.lock'))
  })

  it('supports both space separated and inline values', () => {
    const options = parseCliArgs([
      '--agent=antigravity',
      '--bucket=3p',
      '--max-used=42',
      '--lock-file=C:/tmp/custom.lock',
      '--no-prefer-plus',
      '--dry-run',
      '--json'
    ])
    assert.equal(options.agent, 'antigravity')
    assert.equal(options.bucket, '3p')
    assert.equal(options.maxUsedPercent, 42)
    assert.equal(options.lockFile, 'C:/tmp/custom.lock')
    assert.equal(options.preferPlus, false)
    assert.equal(options.dryRun, true)
    assert.equal(options.json, true)
  })

  it('accepts the boundary values of --max-used', () => {
    assert.equal(parseCliArgs(['--max-used', '0']).maxUsedPercent, 0)
    assert.equal(parseCliArgs(['--max-used', '100']).maxUsedPercent, 100)
  })

  it('recognises help flags', () => {
    assert.equal(parseCliArgs(['--help']).help, true)
    assert.equal(parseCliArgs(['-h']).help, true)
  })

  it('throws on invalid values', () => {
    assert.throws(() => parseCliArgs(['--agent', 'claude']), /Invalid --agent value/)
    assert.throws(() => parseCliArgs(['--bucket', 'gpt']), /Invalid --bucket value/)
    assert.throws(() => parseCliArgs(['--max-used', 'abc']), /Invalid --max-used value/)
    assert.throws(() => parseCliArgs(['--max-used', '101']), /Invalid --max-used value/)
    assert.throws(() => parseCliArgs(['--max-used', '-1']), /Invalid --max-used value/)
    assert.throws(() => parseCliArgs(['--max-used']), /Missing value for --max-used/)
    assert.throws(() => parseCliArgs(['--agent']), /Missing value for --agent/)
    assert.throws(() => parseCliArgs(['--lock-file=']), /Invalid --lock-file value/)
    assert.throws(() => parseCliArgs(['--unknown']), /Unknown argument/)
    assert.throws(() => parseCliArgs(['stray']), /Unknown argument/)
  })
})

describe('withFileLock', () => {
  const tempDirs = []

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'select-account-checks-'))
    tempDirs.push(dir)
    return dir
  }

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates the lock file while running and removes it afterwards', async () => {
    const lockPath = path.join(makeTempDir(), 'run.lock')
    const seen = await withFileLock(lockPath, () => {
      assert.equal(fs.existsSync(lockPath), true)
      const contents = fs.readFileSync(lockPath, 'utf8')
      assert.equal(contents.split('\n')[0], String(process.pid))
      return 'done'
    })
    assert.equal(seen, 'done')
    assert.equal(fs.existsSync(lockPath), false)
  })

  it('holds the lock exclusively until the first caller finishes', async () => {
    const lockPath = path.join(makeTempDir(), 'exclusive.lock')
    const order = []
    let releaseFirst
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve
    })

    const first = withFileLock(lockPath, async () => {
      order.push('first:start')
      await firstGate
      order.push('first:end')
    })
    const second = withFileLock(lockPath, () => {
      order.push('second')
    })

    await new Promise((resolve) => {
      setTimeout(resolve, 300)
    })
    assert.deepEqual(order, ['first:start'])
    releaseFirst()
    await Promise.all([first, second])
    assert.deepEqual(order, ['first:start', 'first:end', 'second'])
    assert.equal(fs.existsSync(lockPath), false)
  })

  it('times out while a fresh lock file is held by someone else', async () => {
    const lockPath = path.join(makeTempDir(), 'held.lock')
    fs.writeFileSync(lockPath, '999999\n0\n')
    await assert.rejects(
      () => withFileLock(lockPath, () => 'never', { timeoutMs: 300, staleMs: 60000 }),
      /Timed out after 300ms/
    )
    assert.equal(fs.existsSync(lockPath), true)
    fs.rmSync(lockPath, { force: true })
  })

  it('reclaims a stale lock file', async () => {
    const lockPath = path.join(makeTempDir(), 'stale.lock')
    fs.writeFileSync(lockPath, '999999\n0\n')
    const staleTime = new Date(Date.now() - 120000)
    fs.utimesSync(lockPath, staleTime, staleTime)

    const value = await withFileLock(lockPath, () => 'reclaimed', {
      timeoutMs: 2000,
      staleMs: 1000
    })
    assert.equal(value, 'reclaimed')
    assert.equal(fs.existsSync(lockPath), false)
  })

  it('releases the lock when the callback throws', async () => {
    const lockPath = path.join(makeTempDir(), 'throwing.lock')
    await assert.rejects(
      () =>
        withFileLock(lockPath, () => {
          throw new Error('boom')
        }),
      /boom/
    )
    assert.equal(fs.existsSync(lockPath), false)
  })
})
