// dsh-orca-rules-plugin.mjs (managed in C:\Users\user\ai-rules)
// Injects the single source of truth AGENTS.md into DSH systemPrompt at runtime.
import { readFileSync } from 'node:fs'
import path from 'node:path'

const RULES_PATH = path.resolve(import.meta.dirname, '../../AGENTS.md')

export const inject = ['systemPrompt']

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'orca-rules',
    order: 800,
    text: () => {
      try {
        return readFileSync(RULES_PATH, 'utf8')
      } catch {
        return ''
      }
    },
    interpolate: false
  })
}
