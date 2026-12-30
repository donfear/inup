import { describe, expect, it } from 'vitest'
import { counting, instructionsIn } from '../../lab/work.mts'

describe('counting', () => {
  const inup = ['node', 'cli.js', '--json']

  it('asks time on macOS and perf on Linux, and writes beside the output of the program', () => {
    expect(counting('r.txt', inup, 'darwin')).toEqual([
      ...['/usr/bin/time', '-l', '-o', 'r.txt'],
      ...inup,
    ])
    expect(counting('r.txt', inup, 'linux', true)).toEqual([
      ...['perf', 'stat', '-x,', '-e', 'instructions:u', '-o', 'r.txt', '--'],
      ...inup,
    ])
  })

  it('leaves the command alone where nothing can count', () => {
    expect(counting('r.txt', inup, 'linux', false)).toEqual(inup)
    expect(counting('r.txt', inup, 'freebsd', true)).toEqual(inup)
  })
})

describe('instructionsIn', () => {
  it.each([
    ['of time', '  84934656  maximum resident set size\n  2275769766  instructions retired\n'],
    ['of perf', '# started on Tue\n\n2275769766,,instructions:u,1000,100.00,,\n'],
  ])('reads the number out of a report %s', (_, report) => {
    expect(instructionsIn(report)).toBe(2_275_769_766)
  })

  it.each([
    ['', 'an empty file'],
    ['<not counted>,,instructions:u,0,100.00,,\n', 'a counter that perf may not use'],
    ['  0.00 real  0.00 user  0.00 sys\n', 'a time without counters'],
    ['                   0  instructions retired\n', 'a counter that does not count'],
  ])('answers null for %j: %s', (report) => {
    expect(instructionsIn(report)).toBeNull()
  })
})
