#!/usr/bin/env node
// 软件工厂极简非空门禁：只拦截空任务、空结单依据与缺失返工教训，不再硬卡中文方括号标题。

import fs from 'node:fs'

export const LESSON_TYPES = ['add-check', 'add-skill', 'remove-rule']
const WRITE_PRESETS = new Set(['build', 'light', 'heavy'])
const READONLY_PRESETS = new Set(['research', 'review'])
const WRITE_ROLES = new Set(['builder', 'worker'])
const READONLY_ROLES = new Set(['planner', 'reviewer'])

const PLACEHOLDER_WORDS = new Set([
  'tbd', 'todo', 'none', 'n/a', 'na', 'null', 'undefined',
  '无', '暂无', '略', '待补充', '待定', 'xxx'
])

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function isPlaceholderText(value) {
  if (typeof value !== 'string') return true
  const text = normalizeText(value)
  if (!text) return true
  if (PLACEHOLDER_WORDS.has(text.toLowerCase())) return true
  return /^<[^<>]*>$/.test(text)
}

export function assertCompatibleDispatchMode({ role, preset } = {}) {
  const presetIsWrite = WRITE_PRESETS.has(preset)
  const presetIsReadonly = READONLY_PRESETS.has(preset)
  const roleIsWrite = WRITE_ROLES.has(role)
  const roleIsReadonly = READONLY_ROLES.has(role)
  if ((presetIsReadonly && roleIsWrite) || (presetIsWrite && roleIsReadonly)) {
    throw new Error(`Dispatch gate blocked: conflicting preset (${preset}) and role (${role})`)
  }
}

export function isReadonlyDispatch({ role, preset } = {}) {
  assertCompatibleDispatchMode({ role, preset })
  return READONLY_PRESETS.has(preset) || READONLY_ROLES.has(role)
}

export function validateDispatchGate(input = {}) {
  const { role, preset, task, specText, specFile, specRef, ticketRef, acceptance, goal, deliverable } = input
  const readonly = isReadonlyDispatch({ role, preset })

  let content = normalizeText(specText)
  if (!content && typeof specFile === 'string' && fs.existsSync(specFile)) {
    content = normalizeText(fs.readFileSync(specFile, 'utf8'))
  }

  const hasTaskId = !isPlaceholderText(task)
  const hasSpecBody = !isPlaceholderText(content)

  if (!hasTaskId && !hasSpecBody) {
    throw new Error('Dispatch gate blocked: non-empty task spec (--spec, --spec-file, or --task) is required')
  }

  return { ok: true, mode: readonly ? 'readonly' : 'write', hasSpecBody: hasSpecBody || hasTaskId }
}

function summarizeEvidence(evidence) {
  if (typeof evidence === 'string') return normalizeText(evidence)
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence)) {
    return normalizeText(evidence.summary) || normalizeText(evidence.command) || normalizeText(evidence.output)
  }
  return ''
}

export function validateSettleEvidenceGate(input = {}) {
  const { outcome, evidence, verifyCmd, verification, reason } = input
  const evidenceSummary = summarizeEvidence(evidence)
  const hasEvidence = !isPlaceholderText(evidenceSummary)
  const verifiedByCommand = Boolean(verification?.ok === true)

  if (outcome === 'succeeded') {
    if (verifyCmd && !verifiedByCommand) {
      throw new Error('Settle evidence gate blocked: verifyCmd failed')
    }
    if (!hasEvidence && !verifiedByCommand) {
      throw new Error('Settle evidence gate blocked: missing evidence (--evidence or passing --verify-cmd)')
    }
    return { ok: true, outcome, evidenceSummary, verifiedByCommand }
  }

  if (outcome === 'failed' || outcome === 'blocked') {
    if (!hasEvidence && isPlaceholderText(reason)) {
      throw new Error('Settle evidence gate blocked: failed/blocked settlement requires --evidence or --reason')
    }
    return { ok: true, outcome, evidenceSummary, verifiedByCommand }
  }

  throw new Error('Settle evidence gate blocked: invalid outcome')
}

export function validateReworkLessonGate(input = {}) {
  const { lessonType, lessonReason, lessonTarget } = input
  const isMistake = Boolean(input.isMistake)
  const reworkCount = input.reworkCount ?? 0

  if (!Number.isInteger(reworkCount) || reworkCount < 0) {
    throw new Error('Rework lesson gate blocked: reworkCount must be a non-negative integer')
  }
  if (reworkCount === 0 && !isMistake) {
    return { ok: true, required: false, lesson: null }
  }
  if (!LESSON_TYPES.includes(lessonType)) {
    throw new Error('Rework lesson gate blocked: invalid --lesson-type (add-check | add-skill | remove-rule)')
  }
  const reason = normalizeText(lessonReason)
  if (isPlaceholderText(reason) || reason.length < 6) {
    throw new Error('Rework lesson gate blocked: missing or too short --lesson-reason')
  }
  return {
    ok: true,
    required: true,
    lesson: {
      type: lessonType,
      reason,
      target: isPlaceholderText(lessonTarget) ? null : normalizeText(lessonTarget)
    }
  }
}
