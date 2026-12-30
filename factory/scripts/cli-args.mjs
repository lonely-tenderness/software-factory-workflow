import { parseArgs } from 'node:util'

export function formatOptionList(options) {
  if (Array.isArray(options)) {
    return options.map(opt => (String(opt).startsWith('-') ? String(opt) : `--${opt}`))
  }
  if (!options || typeof options !== 'object') return []
  return Object.entries(options).map(([name, spec]) => {
    const longFlag = name.startsWith('-') ? name : `--${name}`
    return spec && typeof spec === 'object' && spec.short ? `${longFlag} (-${spec.short})` : longFlag
  })
}

export function formatUnknownOptionError(arg, options, label = 'option') {
  const list = formatOptionList(options)
  const hint = list.length > 0 ? `. Available options: ${list.join(', ')}` : ''
  return `Unknown ${label}: ${String(arg)}${hint}`
}

export function parseCliArgs(config = {}) {
  try {
    return parseArgs(config)
  } catch (error) {
    if (error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const match = /Unknown option '([^']+)'/.exec(String(error.message ?? ''))
      const bad = match ? match[1] : String(error.message ?? 'unknown')
      throw new Error(formatUnknownOptionError(bad, config.options))
    }
    throw error
  }
}
