import { describe, expect, it } from 'vitest'
import { ownCommand } from '../../lab/hunt.mts'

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
