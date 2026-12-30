import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertCompatibleDispatchMode,
  validateDispatchGate,
  validateReworkLessonGate,
  validateSettleEvidenceGate
} from './factory-gates.mjs'

test('validateDispatchGate allows plain non-empty spec without Chinese bracket headers', () => {
  const res = validateDispatchGate({ role: 'reviewer', preset: 'review', specText: 'Review diff for regressions' })
  assert.equal(res.ok, true)
  assert.equal(res.mode, 'readonly')
})

test('validateDispatchGate blocks empty or placeholder spec even when goal is provided', () => {
  assert.throws(() => validateDispatchGate({ role: 'builder', preset: 'build', specText: 'TBD' }), /Dispatch gate blocked/)
  assert.throws(() => validateDispatchGate({ role: 'reviewer', preset: 'review', specText: '   ', goal: 'review' }), /Dispatch gate blocked/)
  assert.throws(() => assertCompatibleDispatchMode({ role: 'builder', preset: 'review' }), /conflicting preset/)
})

test('validateSettleEvidenceGate and validateReworkLessonGate enforce minimal truth checks', () => {
  assert.throws(() => validateSettleEvidenceGate({ outcome: 'succeeded', evidence: '' }), /missing evidence/)
  assert.equal(validateSettleEvidenceGate({ outcome: 'succeeded', evidence: 'checks passed' }).ok, true)
  assert.throws(() => validateReworkLessonGate({ reworkCount: 1, lessonType: 'invalid', lessonReason: 'bad' }), /invalid --lesson-type/)
  assert.equal(validateReworkLessonGate({ reworkCount: 1, lessonType: 'add-check', lessonReason: 'Added effort routing assertion' }).required, true)
})
