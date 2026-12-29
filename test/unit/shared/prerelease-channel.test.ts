import semver from 'semver'
import { describe, expect, it, vi } from 'vitest'
import { prereleasesFor } from '../../../src/shared/prerelease-channel'

/** What there is for somebody on `installed`. All are of 1.0.0. */
function prereleases(installed: string, others: string[]) {
  const from = semver.parse(`1.0.0-${installed}`) as semver.SemVer
  const { own, elsewhere } = prereleasesFor(from, semver.rsort(others.map((one) => `1.0.0-${one}`)))
  const name = (version: string) => version.slice('1.0.0-'.length)
  return {
    newer: own.filter((version) => semver.gt(version, from)).map(name),
    elsewhere: elsewhere.map(name),
  }
}
const newer = (installed: string, ...others: string[]) => prereleases(installed, others).newer
const elsewhere = (installed: string, ...others: string[]) =>
  prereleases(installed, others).elsewhere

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
    ['RC.1-5e64efc', 'RC.2-1a2b3c4'],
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
    ['Alpha.6', 'Beta.1'],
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
    ['another pull request in capitals', 'PR.23096', 'PR.23151'],
    ['a pull request and a commit', '-canary.23096.df8dd7a.0', '-canary.23151.0a8dd7b.0'],
    ['another channel', 'canary.5', 'rc.1'],
    ['another channel with a later letter', 'beta.9', 'preview.1'],
    ['another channel with an earlier stage', 'beta.9', 'next.1'],
    ['a build with something else in it', 'next.3', 'next.4.with-local-changes'],
    ['a build with a word more', 'beta', 'beta.local'],
    ['a build with a word for its number', 'beta.1', 'beta.local'],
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
    // It can look like a date, as the version in use can have one.
    expect(newer('dev-20261111', 'dev-23634425', 'dev-0363bc2b')).toEqual([])
    expect(newer('dev-16207791', 'dev-20261111', 'dev-0363bc2b')).toEqual([])
    // A number this short is none.
    expect(newer('canary.1', 'canary.2', 'canary.0363bc2b')).toEqual(['canary.2'])
  })

  it.each([
    ['preview.2', 'rc.1'],
    ['canary-1620f7b9-20261111', 'rc.1'],
    ['beta.9', 'next.1'],
    ['dev-20261111', 'nightly-20261112'],
    ['next.3', 'next.4.with-local-changes'],
  ])('knows for %s that there is %s on another channel', (from, to) => {
    expect(prereleases(from, [to])).toEqual({ newer: [], elsewhere: [to] })
  })

  it('has the other channels with the newest first, and none that is older or its own', () => {
    expect(elsewhere('dev.5', 'dev.6', 'next.1', 'preview.1', 'canary.7')).toEqual([
      'preview.1',
      'next.1',
    ])
    expect(elsewhere('dev.5', 'dev.6', 'canary.7')).toEqual([])
    // A date is no hash, also where another build has one.
    const builds = ['nightly-20261112', 'canary-0363bc2b']
    expect(elsewhere('dev-20261111', ...builds)).toEqual(['nightly-20261112'])
  })

  it.each([
    ['another commit', 'canary-1620f7b9-20261111', ['canary-2363bc2b-20261105']],
    ['a commit of another channel', 'dev.5', ['experimental-2363bc2b-20261105']],
    ['another pull request', 'pr.23096', ['pr.23151']],
    ['a pull request of another channel', 'dev.5', ['experimental.PR.23151']],
    ['a hash without a letter', 'dev-1620f7b9', ['next-23634425', 'canary-0363bc2b']],
  ])('has no build that nobody can order: %s', (_, from, others) => {
    expect(elsewhere(from, ...others)).toEqual([])
  })

  it('has only prereleases of the same major.minor.patch, and the older ones too', () => {
    const installed = semver.parse('1.0.0-canary-1620f7b9-20261111') as semver.SemVer
    const older = [
      '1.0.0-canary-1620f7b9-20261111',
      '1.0.0-canary-0363bc2b-20261115',
      '1.0.0-beta.1',
    ]
    const others = ['2.0.0-beta.1', '1.0.1-canary.1', ...older, '0.9.0-beta.1', '0.1.0-0']
    expect(prereleasesFor(installed, others)).toEqual({ own: older, elsewhere: [] })
    expect(prereleasesFor(installed, [])).toEqual({ own: [], elsewhere: [] })
  })

  it('has twice as much to do for twice as many versions', () => {
    // Numbered by the runs of a CI, which are too long for a counter and are no dates.
    const looks = (count: number) => {
      const test = vi.spyOn(RegExp.prototype, 'test')
      const builds = Array.from({ length: count }, (_, i) => `0.0.0-${72345678901 + i * 977}`)
      const from = semver.parse('0.0.0-72345678900') as semver.SemVer
      try {
        expect(prereleasesFor(from, builds).own).toHaveLength(count)
        return test.mock.calls.length
      } finally {
        test.mockRestore()
      }
    }
    expect(looks(400) / looks(200)).toBeLessThan(2.5)
  })

  it.each(['constructor', 'toString', 'hasOwnProperty', '--proto--'])(
    'takes a channel for what it is called, also %s',
    (word) => {
      expect(prereleases(`${word}.1`, [`${word}.2`, 'zz.1'])).toEqual({
        newer: [`${word}.2`],
        elsewhere: ['zz.1'],
      })
      expect(newer(word, 'zz')).toEqual([])
    }
  )
})
