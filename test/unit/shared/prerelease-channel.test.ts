import semver from 'semver'
import { describe, expect, it, vi } from 'vitest'
import { prereleasesFor } from '../../../src/shared/prerelease-channel'

/** The newer ones of `others` that somebody on `installed` is offered. All are of 1.0.0. */
function newer(installed: string, ...others: string[]): string[] {
  const from = semver.parse(`1.0.0-${installed}`) as semver.SemVer
  return prereleasesFor(
    from,
    others.map((one) => `1.0.0-${one}`)
  )
    .filter((version) => semver.gt(version, from))
    .map((version) => version.slice('1.0.0-'.length))
}

describe('prereleasesFor()', () => {
  it.each([
    ['beta.6', 'beta.7'],
    ['beta.9', 'beta.10'],
    ['rc1', 'rc2'],
    ['0', '1'],
    ['beta', 'beta.1'],
    ['lts.1', 'lts.2'],
    ['preview.9', 'preview.10'],
    ['canary.5', 'canary.12'],
    ['dev.20261201', 'dev.20261215'],
    ['dev.20261201093015', 'dev.20261201150000'],
    ['nightly-20261111-1620f7b9', 'nightly-20261112-0363bc2b'],
    ['next-1799999999000', 'next-1800000000000'],
    // Hashes that look like a word with a number, as `rc1` is one.
    ['dev.20260214.sha.ecfc615', 'dev.20260229.sha.abc0059'],
    // The second beta, with the commit it was built from.
    ['beta.1-5e64efc', 'beta.2-1a2b3c4'],
  ])('takes %s to %s, the next one of its channel', (from, to) => {
    expect(newer(from, to)).toEqual([to])
  })

  it.each([
    ['alpha.6', 'beta.1'],
    ['alpha.6', 'rc.0'],
    ['beta.11', 'rc.1'],
    ['beta-26f2496093-20261014', 'rc-1a2b3c4d5e-20261101'],
    ['beta.6-cefee57', 'rc.5-ab785fc'],
    ['next.7', 'rc.0'],
    ['beta.4', 'gamma.1'],
    ['gamma.8', 'rc.10'],
  ])('takes %s to %s, the next stage', (from, to) => {
    expect(newer(from, to)).toEqual([to])
  })

  it.each([
    ['another commit', 'canary-1620f7b9-20261111', 'canary-2363bc2b-20261105'],
    ['another commit, later', 'canary-1620f7b9-20261111', 'canary-2363bc2b-20261115'],
    ['another commit on the same day', 'nightly-20261111-1620f7b9', 'nightly-20261111-2363bc2b'],
    ['a commit without a date', 'experimental.1620f7b9', 'experimental.2363bc2b'],
    ['a commit described by git', 'dev.gabc1234', 'dev.gbcd1234'],
    ['another pull request', 'pr.23096', 'pr.23151'],
    ['a pull request and a commit', '-canary.23096.df8dd7a.0', '-canary.23151.0a8dd7b.0'],
    ['another channel', 'canary.5', 'rc.1'],
    ['another channel with a later letter', 'beta.9', 'preview.1'],
    ['another channel with an earlier stage', 'beta.9', 'next.1'],
    ['a build with something else in it', 'next.3', 'next.4.with-local-changes'],
    ['a build with a word more', 'beta', 'beta.local'],
    ['the same number in other digits', 'rc01', 'rc1'],
    ['a build of something else', 'alpha.9', 'alpha.9.canary.pr.77'],
  ])('leaves out %s: %s, %s', (_, from, to) => {
    expect(semver.gt(`1.0.0-${to}`, `1.0.0-${from}`)).toBe(true)
    expect(newer(from, to)).toEqual([])
  })

  it('knows a hash without a letter by the other builds', () => {
    const [from, to] = ['canary-16207791-20261111', 'canary-23634425-20261105']
    expect(newer(from, to, 'canary-0363bc2b-20261101')).toEqual([])
    expect(newer('build.162077', 'build.236344', 'build')).toEqual(['build.236344'])
    // A number this short is none.
    expect(newer('canary.1', 'canary.2', 'canary.0363bc2b')).toEqual(['canary.2'])
  })

  it('has only prereleases of the same major.minor.patch, and the older ones too', () => {
    const installed = semver.parse('1.0.0-canary-1620f7b9-20261111') as semver.SemVer
    const older = [
      '1.0.0-canary-1620f7b9-20261111',
      '1.0.0-canary-0363bc2b-20261115',
      '1.0.0-beta.1',
    ]
    expect(
      prereleasesFor(installed, ['2.0.0-beta.1', '1.0.1-canary.1', ...older, 'not a version'])
    ).toEqual(older)
  })

  it('has twice as much to do for twice as many versions', () => {
    // Numbered by the runs of a CI, which are too long for a counter and are no dates.
    const looks = (count: number) => {
      const test = vi.spyOn(RegExp.prototype, 'test')
      const builds = Array.from({ length: count }, (_, i) => `0.0.0-${72345678901 + i * 977}`)
      const from = semver.parse('0.0.0-72345678900') as semver.SemVer
      try {
        expect(prereleasesFor(from, builds)).toHaveLength(count)
        return test.mock.calls.length
      } finally {
        test.mockRestore()
      }
    }
    expect(looks(400) / looks(200)).toBeLessThan(2.5)
  })

  it('takes a channel for what it is called, whatever that is', () => {
    expect(newer('constructor.1', 'constructor.2', 'z.1')).toEqual(['constructor.2'])
  })
})
