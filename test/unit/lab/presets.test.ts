import { describe, expect, it } from 'vitest'
import { parseKeys, randomSession } from '../../lab/fuzz.mts'
import { buildPreset, isUnordered, offeredOf, targets } from '../../lab/presets.mts'

describe('isUnordered', () => {
  it.each([
    ['19.3.0-canary-1620f7b9-20261111', true],
    ['0.0.0-experimental-1620f7b9-20261111', true],
    ['0.0.0-fec00a869', true],
    ['1.0.0-beta.9-e89174b', true],
    ['1.0.0-beta.20', false],
    ['16.0.0-canary.12', false],
    ['6.1.0-dev.20261201', false],
    ['1.4.5-lts.1', false],
    ['1.2.3', false],
  ])('knows whether %s has the hash of a commit in it: %s', (version, expected) => {
    expect(isUnordered(version)).toBe(expected)
  })

  it('never offers one such build for another, but the stable version', () => {
    const canary = '19.3.0-canary-1620f7b9-20261111'
    const versions = [canary, '19.3.0-canary-2363bc2b-20261105', '19.2.0']
    expect(targets(canary, versions)).toEqual({ range: undefined, latest: undefined })
    expect(targets(canary, [...versions, '19.3.0']).range).toBe('19.3.0')
  })
})

describe('targets', () => {
  it.each([
    ['^1.0.0', ['1.0.0', '1.2.0', '2.0.0'], { range: '1.2.0', latest: '2.0.0' }],
    ['~1.0.0', ['1.0.0', '1.0.9', '1.9.0'], { range: '1.0.9', latest: '1.9.0' }],
    ['1.0.0', ['1.0.0', '1.1.0'], { range: '1.1.0' }],
    ['^0.2.3', ['0.2.3', '0.2.9', '0.9.1'], { range: '0.2.9', latest: '0.9.1' }],
    ['0.2.3', ['0.2.3', '0.2.9', '0.9.1'], { range: '0.2.9', latest: '0.9.1' }],
    ['0.0.3', ['0.0.3', '0.0.4'], { latest: '0.0.4' }],
    ['^1.0.0', ['1.0.0', '2.0.0-beta.1'], {}],
    ['^2.0.0-beta.1', ['2.0.0-beta.1', '2.0.0-beta.2'], { range: '2.0.0-beta.2' }],
  ])('offers for %s out of %j', (spec, versions, expected) => {
    expect(targets(spec, versions)).toEqual(expected)
  })
})

describe('offeredOf', () => {
  const offered = (installed: string, tag: string | undefined, ...releases: string[]) =>
    offeredOf(
      {
        name: 'pkg',
        releases: releases.map((one) => ({
          version: one.replace('!', ''),
          ...(one.endsWith('!') && { deprecated: 'gone' }),
        })),
        ...(tag && { tags: { latest: tag } }),
      },
      installed
    ).map(({ version }) => version)

  it('stops at the latest tag, unless the version in use is above it', () => {
    expect(offered('1.0.0', '1.2.0', '1.0.0', '1.2.0', '2.0.0')).toEqual(['1.0.0', '1.2.0'])
    expect(offered('1.3.0', '1.2.0', '1.3.0', '2.0.0')).toEqual(['1.3.0', '2.0.0'])
    expect(offered('1.0.0', undefined, '1.0.0', '2.0.0')).toEqual(['1.0.0', '2.0.0'])
  })

  it('leaves out a deprecated version while another one fits', () => {
    expect(offered('1.0.0', undefined, '1.0.0', '1.1.0!')).toEqual(['1.0.0'])
    expect(offered('1.0.0', undefined, '1.0.0!', '1.1.0!', '1.2.0', '1.3.0!')).toEqual([
      ...['1.0.0', '1.1.0', '1.2.0'],
    ])
    expect(offered('1.0.0', undefined, '1.0.0!', '1.1.0!', '2.0.0-rc.1')).toHaveLength(3)
  })
})

describe('presets', () => {
  it('builds the same project from the same seed, and another from the next', () => {
    expect(buildPreset('random:7')).toEqual(buildPreset('random:7'))
    expect(buildPreset('random:7').files).not.toEqual(buildPreset('random:8').files)
    expect(() => buildPreset('nope')).toThrow('unknown preset "nope"')
  })

  it('expects no row for a package that is up to date or can not be looked up', () => {
    const names = (preset: string) => buildPreset(preset).rows.map((row) => row.name)
    expect(names('current')).toEqual([])
    expect(names('mixed')).not.toContain('up-to-date')
    expect(names('hostile')).not.toContain('missing-package')
  })

  it('holds back versions that are too young, and keeps what is left', () => {
    const rows = Object.fromEntries(buildPreset('cooldown').rows.map((row) => [row.name, row]))
    expect(rows['all-old']).toMatchObject({ range: '^1.2.0', latest: '^2.0.0' })
    expect(rows['all-old'].held).toBeUndefined()
    expect(rows['young-major']).toMatchObject({ range: '^1.2.0', latest: null, held: true })
    expect(rows['all-young']).toMatchObject({ range: null, latest: null, held: true })
  })
})

describe('marks', () => {
  it('names the severity as it is, and what there is to say about the newest version', () => {
    const marks = (preset: string) =>
      Object.fromEntries(buildPreset(preset).rows.map((row) => [row.name, row.marks.join(' ')]))
    expect(marks('mixed')).toMatchObject({
      ...{ 'low-risk': 'LOW', 'moderate-risk': 'MOD', 'high-risk': 'HIGH' },
      ...{ 'critical-risk': 'CRIT', 'both-targets': '' },
      ...{ deprecated: 'DEPR', 'taken-back': '', 'needs-newer-node': 'ENG' },
    })
    expect(marks('cooldown')).toMatchObject({ 'all-old': '', 'all-young': 'HELD' })
  })
})

describe('sessions', () => {
  it('presses the same keys for the same seed', () => {
    expect(randomSession(3, 50)).toEqual(randomSession(3, 50))
    expect(randomSession(3, 50).keys).toHaveLength(50)
  })

  it('reads keys as they are written on the command line', () => {
    expect(parseKeys('down, / a 80x24  esc')).toEqual(['down', '/', 'a', '80x24', 'esc'])
    expect(() => parseKeys('down nope')).toThrow('unknown key "nope"')
  })
})
