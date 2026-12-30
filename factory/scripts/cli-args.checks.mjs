import test from 'node:test'
import assert from 'node:assert/strict'
import { formatOptionList, formatUnknownOptionError, parseCliArgs } from './cli-args.mjs'

test('parseCliArgs lists available options when an unknown flag is passed', () => {
  const options = {
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    days: { type: 'string' }
  }
  const parsed = parseCliArgs({ args: ['--json', '--days', '7'], options })
  assert.equal(parsed.values.json, true)
  assert.equal(parsed.values.days, '7')

  assert.throws(
    () => parseCliArgs({ args: ['--bogus'], options }),
    /Unknown option: --bogus\. Available options: --json, --help \(-h\), --days/
  )
})

test('formatUnknownOptionError formats list and preserves custom label', () => {
  assert.deepEqual(formatOptionList(['--a', 'b']), ['--a', '--b'])
  const msg = formatUnknownOptionError('--bad', ['--agent', '--json'], 'argument')
  assert.equal(msg, 'Unknown argument: --bad. Available options: --agent, --json')
})
