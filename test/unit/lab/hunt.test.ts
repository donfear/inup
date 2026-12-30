import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { Catch, ownCommand } from '../../lab/hunt.mts'
import type { IssueStore } from '../../lab/issues.mts'

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  // Every command of the lab comes back with nothing found.
  spawnSync: vi.fn(() => ({ status: 0 })),
}))

describe('ownCommand', () => {
  it('reads the commands the lab writes into its issues', () => {
    expect(ownCommand('upgrade 12')).toEqual(['upgrade', '12'])
    expect(ownCommand('keys-while-loading')).toEqual(['keys-while-loading'])
    expect(ownCommand("replay --preset random:7 --size 80x24 'down space ;'")).toEqual([
      ...['replay', '--preset', 'random:7', '--size', '80x24', 'down space ;'],
    ])
  })

  it.each([
    '',
    'list; touch x',
    'keys; touch x',
    '$(touch x)',
    'evidence 1 --publish',
    'replay --cli /tmp/other.js down',
    "replay down -- --verify 'touch x'",
  ])('takes nothing else from a file anybody can edit: %s', (text) => {
    expect(ownCommand(text)).toBeNull()
  })
})

describe('a picker bug found in another build', () => {
  it('is tried again with that build, not with this one', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const finding = { check: 'lost-row', detail: 'react is missing' }
    new Catch({} as IssueStore).addPicker('keys', finding, 'pnpm lab keys', '/other/cli.js')
    const tried = vi.mocked(spawnSync).mock.calls.map(([, args]) => args?.slice(1))
    expect(tried).toEqual(Array.from({ length: 5 }, () => ['keys', '--cli', '/other/cli.js']))
    vi.restoreAllMocks()
  })
})
