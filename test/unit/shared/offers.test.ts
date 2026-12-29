import semver from 'semver'
import { describe, expect, it, vi } from 'vitest'
import { describeNotOffered, notOfferedLines, selectOffers } from '../../../src/shared/offers'
import { type ParsedVersions, parseVersions } from '../../../src/shared/versions'
import { makePackageInfo } from '../../fixtures/package-info-factory'

/** A package as the registry describes it: `tag` is `latest`, `gone` are the deprecated versions. */
function published(
  versions: string[],
  { tag, gone = {} }: { tag?: string; gone?: Record<string, string> } = {}
): ParsedVersions {
  return parseVersions(
    JSON.stringify({
      ...(tag ? { 'dist-tags': { latest: tag } } : {}),
      versions: Object.fromEntries(
        versions.map((version) => [version, gone[version] ? { deprecated: gone[version] } : {}])
      ),
    })
  )
}

/** What is left of it for somebody who declares `specifier`. */
function offersFor(specifier: string, parsed: ParsedVersions) {
  const installed = semver.minVersion(specifier) as semver.SemVer
  const { data, deprecated, notOffered } = selectOffers(parsed, installed, specifier)
  const { latestVersion: latest, allVersions: stable, prereleaseVersions: prereleases } = data
  return { latest, stable, prereleases, tagged: data.taggedPrerelease, deprecated, notOffered }
}

describe('selectOffers()', () => {
  describe('the latest tag', () => {
    const above = (version: string, latestTag: string) => ({
      version,
      reason: 'aboveLatestTag',
      latestTag,
    })

    it('is the ceiling, and what is above it is named', () => {
      const offers = offersFor(
        '^1.0.0',
        published(['1.0.0', '1.5.0', '2.0.0', '3.0.0'], { tag: '1.5.0' })
      )
      expect(offers).toMatchObject({ latest: '1.5.0', stable: ['1.5.0', '1.0.0'] })
      expect(offers.notOffered).toEqual([above('3.0.0', '1.5.0')])
    })

    it('stays the ceiling for somebody who is on it', () => {
      const offers = offersFor('1.5.0', published(['1.5.0', '2.0.0'], { tag: '1.5.0' }))
      expect(offers).toMatchObject({ latest: '1.5.0', stable: ['1.5.0'] })
      expect(offers.notOffered).toEqual([above('2.0.0', '1.5.0')])
    })

    it('says nothing to somebody who is past it', () => {
      const parsed = published(['1.5.0', '2.0.0', '2.1.0'], { tag: '1.5.0' })
      expect(offersFor('^2.0.0', parsed)).toMatchObject({ latest: '2.1.0', notOffered: [] })
      const beta = published(['1.5.0', '2.0.0-beta.1', '2.0.0-beta.2', '2.0.0'], { tag: '1.5.0' })
      expect(offersFor('^2.0.0-beta.1', beta)).toMatchObject({ latest: '2.0.0', notOffered: [] })
    })

    it.each([
      ['there is none', undefined],
      ['its version is not there', '1.7.0'],
    ])('sets no ceiling when %s', (_, tag) => {
      const offers = offersFor('^1.0.0', published(['1.0.0', '1.5.0', '2.0.0'], { tag }))
      expect(offers).toMatchObject({ latest: '2.0.0', notOffered: [] })
    })

    it('holds for prereleases as well', () => {
      const parsed = published(['1.0.0-beta.1', '1.0.0-beta.2', '1.0.0-beta.3'], {
        tag: '1.0.0-beta.2',
      })
      const offers = offersFor('^1.0.0-beta.1', parsed)
      expect(offers).toMatchObject({
        latest: '1.0.0-beta.2',
        prereleases: ['1.0.0-beta.2', '1.0.0-beta.1'],
      })
      expect(offers.notOffered).toEqual([above('1.0.0-beta.3', '1.0.0-beta.2')])
      const newest = published(['1.0.0-beta.1', '1.0.0-beta.2'], { tag: '1.0.0-beta.2' })
      expect(offersFor('1.0.0-beta.2', newest).notOffered).toEqual([])
    })

    it('needs no word about a version above it that its author took back', () => {
      const parsed = published(['0.79.0', '0.89.1', '1000.0.0'], {
        tag: '0.89.1',
        gone: { '1000.0.0': 'Accidentally published' },
      })
      expect(offersFor('^0.79.0', parsed)).toMatchObject({ latest: '0.89.1', notOffered: [] })
    })

    it('can be on a prerelease, which is named and not offered', () => {
      const parsed = published(['1.0.0', '1.1.0', '2.0.0-rc.1', '2.0.0'], { tag: '2.0.0-rc.1' })
      const offers = offersFor('^1.0.0', parsed)
      expect(offers).toMatchObject({ latest: '1.1.0', stable: ['1.1.0', '1.0.0'] })
      expect(offers.notOffered).toEqual([
        above('2.0.0', '2.0.0-rc.1'),
        { version: '2.0.0-rc.1', reason: 'prerelease' },
      ])
      // For somebody on that channel it is an update like any other.
      expect(offersFor('2.0.0-beta.1', parsed)).toMatchObject({ latest: '2.0.0-rc.1' })
    })

    it('is no prerelease because it is on a version that is in no list', () => {
      // Build metadata makes it another version than 1.1.0, which no package manager offers.
      const parsed = published(['1.0.0', '1.1.0', '1.1.0+build.5', '1.2.0'], {
        tag: '1.1.0+build.5',
      })
      expect(offersFor('^1.0.0', parsed)).toMatchObject({
        latest: '1.1.0',
        notOffered: [above('1.2.0', '1.1.0+build.5')],
      })
      expect(offersFor('^1.1.0', parsed).notOffered).toEqual([above('1.2.0', '1.1.0+build.5')])
      const only = published(['1.0.0', '1.1.0+build.5'], { tag: '1.1.0+build.5' })
      expect(offersFor('^1.0.0', only)).toMatchObject({ latest: '1.0.0', notOffered: [] })
      expect(offersFor('1.0.0-beta.1', only)).toMatchObject({ latest: '1.0.0', notOffered: [] })
    })

    it('leaves nothing above the version in use, when that is all there is', () => {
      const offers = offersFor('^1.0.0', published(['2.0.0'], { tag: '2.0.0' }))
      expect(offers.latest).toBe('2.0.0')
      const none = offersFor('^1.0.0', published(['2.0.0', '2.0.0-rc.1'], { tag: '2.0.0-rc.1' }))
      expect(none).toMatchObject({ latest: '1.0.0', stable: [] })
    })
  })

  describe('deprecated versions', () => {
    const gone = { '1.2.0': 'broken', '2.1.0': 'use 2.0' }

    it('are left out while there is one that is not, and named where they would have been', () => {
      const offers = offersFor(
        '^1.0.0',
        published(['1.0.0', '1.1.0', '1.2.0', '2.0.0', '2.1.0'], { gone })
      )
      expect(offers).toMatchObject({ latest: '2.0.0', stable: ['2.0.0', '1.1.0', '1.0.0'] })
      expect(offers.deprecated).toEqual(['2.1.0', '1.2.0'])
      expect(offers.notOffered).toEqual([
        { version: '2.1.0', reason: 'deprecated', deprecated: 'use 2.0' },
        { version: '1.2.0', reason: 'deprecated', deprecated: 'broken' },
      ])
    })

    it('need no word when a newer one is on offer anyway', () => {
      const parsed = published(['1.0.0', '1.1.0', '1.2.0', '1.3.0'], { gone })
      expect(offersFor('^1.0.0', parsed)).toMatchObject({ latest: '1.3.0', notOffered: [] })
    })

    it('are no update for somebody on one that is not', () => {
      const offers = offersFor('^1.0.0', published(['1.0.0', '1.2.0'], { gone, tag: '1.2.0' }))
      expect(offers).toMatchObject({ latest: '1.0.0', stable: ['1.0.0'] })
      expect(offers.notOffered).toEqual([
        { version: '1.2.0', reason: 'deprecated', deprecated: 'broken' },
      ])
    })

    it('are offered up to the first one that is not deprecated', () => {
      // As with eslint: all of 8.x is deprecated, and 8.57.1 is still the best of it.
      const all = { '8.56.0': 'old', '8.57.0': 'old', '8.57.1': 'old', '9.1.0': 'broken' }
      const parsed = published([...Object.keys(all), '9.0.0'], { gone: all })
      const offers = offersFor('^8.56.0', parsed)
      expect(offers).toMatchObject({
        latest: '9.0.0',
        stable: ['9.0.0', '8.57.1', '8.57.0', '8.56.0'],
      })
      expect(offers.notOffered).toEqual([
        { version: '9.1.0', reason: 'deprecated', deprecated: 'broken' },
      ])
    })

    it('are left out between two that are not, also for somebody on a deprecated one', () => {
      const all = { '1.0.0': 'old', '1.2.0': 'broken' }
      const parsed = published(['1.0.0', '1.1.0', '1.2.0', '1.3.0'], { gone: all })
      expect(offersFor('^1.0.0', parsed)).toMatchObject({
        latest: '1.3.0',
        stable: ['1.3.0', '1.1.0', '1.0.0'],
        deprecated: ['1.2.0'],
      })
    })

    it('are offered when there are no others, also from a version that is not there', () => {
      const all = { '1.1.0': 'gone', '1.2.0': 'gone' }
      const offers = offersFor('^1.0.0', published(['1.1.0', '1.2.0'], { gone: all }))
      expect(offers).toMatchObject({ latest: '1.2.0', deprecated: [], notOffered: [] })
    })

    it('can be prereleases', () => {
      const parsed = published(['1.0.0-beta.1', '1.0.0-beta.2', '1.0.0-beta.3'], {
        gone: { '1.0.0-beta.3': 'broken' },
      })
      expect(offersFor('^1.0.0-beta.1', parsed)).toMatchObject({
        latest: '1.0.0-beta.2',
        prereleases: ['1.0.0-beta.2', '1.0.0-beta.1'],
        notOffered: [{ version: '1.0.0-beta.3', reason: 'deprecated' }],
      })
    })
  })

  describe('prereleases', () => {
    it('are offered to a prerelease of the same version only', () => {
      const parsed = published(['1.4.9-beta.1', '1.4.9-beta.2', '1.5.0-beta.1', '5.0.0-rc.1'])
      expect(offersFor('^1.4.9-beta.1', parsed)).toMatchObject({
        latest: '1.4.9-beta.2',
        prereleases: ['1.4.9-beta.2', '1.4.9-beta.1'],
      })
      const stable = published(['1.4.9-beta.1', '4.0.0', '5.0.0-rc.1'])
      expect(offersFor('^1.4.9-beta.1', stable)).toMatchObject({ latest: '4.0.0' })
    })

    it('are not offered in the order of their hashes', () => {
      const installed = '19.3.0-canary-1620f7b9-20261111'
      const parsed = published(['19.2.0', installed, '19.3.0-canary-2363bc2b-20261105'])
      const nothing = { latest: installed, prereleases: [installed], notOffered: [] }
      expect(offersFor(installed, parsed)).toMatchObject(nothing)
      // Nobody knows either whether it is a newer one that is left out.
      const only = published([installed, '19.3.0-canary-2363bc2b-20261105'])
      expect(offersFor(installed, only)).toMatchObject(nothing)
    })

    it('are named when they are of another channel and newer than what is on offer', () => {
      const all = ['1.0.0-preview.1', '1.0.0-preview.2', '1.0.0-rc.1']
      expect(offersFor('^1.0.0-preview.1', published(all))).toMatchObject({
        latest: '1.0.0-preview.2',
        notOffered: [{ version: '1.0.0-rc.1', reason: 'otherChannel' }],
      })
      const released = published([...all, '1.0.0'])
      expect(offersFor('^1.0.0-preview.1', released)).toMatchObject({ notOffered: [] })
      // Rather one that is not deprecated, and once, also when the tag is on it.
      const named = (gone: Record<string, string>, tag?: string) =>
        offersFor('^1.0.0-preview.2', published([...all, '1.0.0-rc.2'], { gone, tag })).notOffered
      const [rc1, rc2] = ['1.0.0-rc.1', '1.0.0-rc.2']
      expect(named({ [rc2]: 'broken' })).toEqual([{ version: rc1, reason: 'otherChannel' }])
      expect(named({ [rc1]: 'broken', [rc2]: 'broken' })).toEqual([
        { version: rc2, reason: 'otherChannel', deprecated: 'broken' },
      ])
      expect(named({ [rc1]: 'broken', [rc2]: 'broken' }, rc2)).toEqual([
        { version: rc2, reason: 'deprecated', deprecated: 'broken' },
      ])
    })

    describe('that the tag is on', () => {
      const beta = '7.0.0-beta.1'
      const all = [beta, '7.0.0-beta.2', '9.0.0-beta.3']
      const tag = '9.0.0-beta.3'

      it('are the latest to a prerelease, of whatever version or channel, and stay out of the lists', () => {
        const offers = offersFor(beta, published(all, { tag }))
        expect(offers).toMatchObject({
          latest: tag,
          tagged: tag,
          stable: [],
          prereleases: ['7.0.0-beta.2', beta],
          notOffered: [],
        })
        const channels = published(['1.0.0-dev.1', '1.0.0-dev.2', '1.0.0-rc.1'], {
          tag: '1.0.0-rc.1',
        })
        expect(offersFor('1.0.0-dev.1', channels)).toMatchObject({
          latest: '1.0.0-rc.1',
          prereleases: ['1.0.0-dev.2', '1.0.0-dev.1'],
          notOffered: [],
        })
      })

      it('come after a newer stable version, but not after an older one', () => {
        const named = { version: tag, reason: 'prerelease' }
        const released = published([...all, '6.0.0', '7.0.0'], { tag })
        expect(offersFor(beta, released)).toMatchObject({
          latest: '7.0.0',
          tagged: undefined,
          notOffered: [named],
        })
        const before = published([...all, '6.0.0'], { tag })
        expect(offersFor(beta, before)).toMatchObject({ latest: tag, notOffered: [] })
        // To a stable version it is no update.
        expect(offersFor('7.0.0', released)).toMatchObject({ latest: '7.0.0', tagged: undefined })
        expect(offersFor('7.0.0', released).notOffered).toEqual([named])
      })

      it('are left out when they are deprecated, unless everything is', () => {
        const gone = { [tag]: 'broken' }
        expect(offersFor(beta, published(all, { tag, gone }))).toMatchObject({
          latest: '7.0.0-beta.2',
          tagged: undefined,
          notOffered: [{ version: tag, reason: 'deprecated', deprecated: 'broken' }],
        })
        const every = Object.fromEntries(all.map((version) => [version, 'broken']))
        expect(offersFor(beta, published(all, { tag, gone: every }))).toMatchObject({
          latest: tag,
          notOffered: [],
        })
        const stable = published(['7.0.0', tag], { tag, gone })
        expect(offersFor('7.0.0', stable).notOffered).toEqual([
          { version: tag, reason: 'prerelease' },
        ])
      })

      it('are neither offered nor named when a hash hides whether they are newer', () => {
        const [from, to] = ['1.0.0-dev-1620f7b9-20261111', '1.0.0-dev-2363bc2b-20261105']
        const builds = published([from, to], { tag: to })
        expect(offersFor(from, builds)).toMatchObject({ latest: from, notOffered: [] })
        const next = published([from, '1.0.1-dev-0363bc2b-20261115'], {
          tag: '1.0.1-dev-0363bc2b-20261115',
        })
        expect(offersFor(from, next)).toMatchObject({ latest: '1.0.1-dev-0363bc2b-20261115' })
      })
    })

    it('are named when there is nothing else', () => {
      const all = ['1.0.0-alpha.1', '1.0.0-alpha.2']
      const newest = [{ version: '1.0.0-alpha.2', reason: 'prerelease' }]
      expect(offersFor('^0.9.0', published(all)).notOffered).toEqual(newest)
      expect(offersFor('^2.0.0', published(all)).notOffered).toEqual(newest)
      expect(offersFor('^0.9.0', published(all, { tag: '1.0.0-alpha.1' })).notOffered).toEqual([
        { version: '1.0.0-alpha.1', reason: 'prerelease' },
      ])
    })
  })

  it('has every newer stable version on demand, the lowest first, and why it is not on offer', () => {
    const gone = { '1.2.0': 'broken', '3.0.0': 'too early' }
    const newer = (specifier: string, versions: string[], tag?: string) =>
      selectOffers(
        published(versions, { gone, tag }),
        semver.minVersion(specifier) as semver.SemVer,
        specifier
      ).newerVersions()
    const all = ['0.9.0', '1.0.0', '1.1.0', '1.2.0', '1.3.0', '2.0.0-rc.1', '2.0.0', '3.0.0']
    expect(newer('^1.0.0', all, '1.3.0')).toEqual([
      { version: '1.1.0', reason: 'notNewest' },
      { version: '1.2.0', reason: 'deprecated', deprecated: 'broken' },
      { version: '1.3.0', reason: 'notNewest' },
      { version: '2.0.0', reason: 'aboveLatestTag', latestTag: '1.3.0' },
      {
        version: '3.0.0',
        reason: 'aboveLatestTag',
        latestTag: '1.3.0',
        deprecated: 'too early',
      },
    ])
    // Not the one in use, nor the prereleases of its own channel.
    expect(newer('2.0.0', all.slice(0, -1))).toEqual([])
    expect(newer('2.0.0-rc.0', all.slice(0, -1))).toEqual([
      { version: '2.0.0', reason: 'notNewest' },
    ])
  })

  it('has hardly more to do for thousands of versions', () => {
    // A monorepo declares the same package in many ways, and this runs for each of them.
    const steps = (count: number) => {
      const parsed = published(Array.from({ length: count }, (_, i) => `1.${i}.0`))
      const counted = [
        vi.spyOn(semver.SemVer.prototype, 'format'),
        vi.spyOn(Map.prototype, 'has'),
        vi.spyOn(Set.prototype, 'has'),
      ]
      try {
        expect(offersFor('^1.0.0', parsed).stable).toBe(parsed.allVersions)
        return counted.reduce((sum, { mock }) => sum + mock.calls.length, 0)
      } finally {
        for (const one of counted) one.mockRestore()
      }
    }
    expect(steps(100)).toBeGreaterThan(0)
    expect(steps(3200)).toBeLessThan(2 * steps(100))
  })

  it('keeps the publish times, but not the notes, which count places in all versions', () => {
    const publishTimes = { '1.0.0': '2026-01-01T00:00:00.000Z' }
    const gone = { '1.0.0': 'broken' }
    const parsed = { ...published(['1.0.0'], { gone }), publishTimes }
    const { data } = selectOffers(parsed, semver.parse('1.0.0') as semver.SemVer, '1.0.0')
    expect(data.publishTimes).toBe(publishTimes)
    expect(data).not.toHaveProperty('deprecations')
    expect(data).not.toHaveProperty('engines')
  })
})

describe('describeNotOffered()', () => {
  it('says why', () => {
    expect(describeNotOffered({ reason: 'aboveLatestTag', latestTag: '1.5.0' })).toBe(
      "above the registry's latest tag (1.5.0)"
    )
    expect(describeNotOffered({ reason: 'deprecated' })).toBe('deprecated')
    expect(describeNotOffered({ reason: 'prerelease' })).toBe('a prerelease')
    expect(describeNotOffered({ reason: 'otherChannel' })).toBe('a prerelease of another channel')
    expect(describeNotOffered({ reason: 'notNewest' })).toBe('not the newest version')
  })

  it('has every reason', () => {
    const deprecated = 'broken'
    expect(describeNotOffered({ reason: 'deprecated', deprecated })).toBe('deprecated')
    expect(describeNotOffered({ reason: 'notNewest', deprecated })).toBe(
      'not the newest version and deprecated'
    )
    const above = { reason: 'aboveLatestTag' as const, latestTag: '1.5.0' }
    const all = { ...above, inCooldown: true as const, majorIgnored: true as const, deprecated }
    expect(describeNotOffered(all)).toBe(
      "above the registry's latest tag (1.5.0), still inside the cooldown, held back by ignoreMajor and deprecated"
    )
  })
})

describe('notOfferedLines()', () => {
  it('has one line for each version, however many files declare the package', () => {
    const above = { version: '3.0.0', reason: 'aboveLatestTag' as const, latestTag: '1.5.0' }
    const gone = { version: '1.4.0', reason: 'deprecated' as const, deprecated: 'broken' }
    const zod = makePackageInfo({ name: 'zod', notOffered: [above, gone] })
    const other = makePackageInfo({ name: 'zod', packageJsonPath: '/b', notOffered: [above] })
    expect(notOfferedLines([zod, other, makePackageInfo()])).toEqual([
      'Not offered (2):',
      "  zod  3.0.0  above the registry's latest tag (1.5.0)",
      '  zod  1.4.0  deprecated',
    ])
    expect(notOfferedLines([makePackageInfo()])).toEqual([])
  })
})
