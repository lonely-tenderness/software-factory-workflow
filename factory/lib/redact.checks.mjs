import assert from 'node:assert/strict'
import test from 'node:test'
import {
  containsPlaintextSecret,
  findPrivateLeaks,
  hasPrivateData,
  redactStrictText,
  sanitizeMetricText,
  sanitizeSecrets
} from './redact.mjs'

test('redact module sanitizes paths, tokens, emails, and usernames consistently', () => {
  const dirty = 'path C:\\Users\\alice\\secret.txt token sk-1234567890abcdefghij mail alice@example.com'
  assert.equal(hasPrivateData(dirty), true)
  const metricClean = sanitizeMetricText(dirty)
  assert.ok(!metricClean.includes('alice\\secret.txt'))
  assert.ok(!metricClean.includes('sk-1234567890'))

  const handoffClean = sanitizeSecrets(dirty)
  assert.equal(handoffClean.redacted, 1)
  assert.ok(handoffClean.text.includes('[REDACTED_SECRET]'))

  const strictClean = redactStrictText(dirty, { username: 'alice' })
  assert.deepEqual(findPrivateLeaks(strictClean, { username: 'alice' }), [])

  const jsonSecret = '{"env":{"ANTHROPIC_AUTH_TOKEN":"real-secret-token-value-123456"}}'
  assert.equal(containsPlaintextSecret(jsonSecret), true)
  assert.equal(containsPlaintextSecret('{"env":{"ANTHROPIC_AUTH_TOKEN":"${ANTHROPIC_AUTH_TOKEN}"}}'), false)
})
