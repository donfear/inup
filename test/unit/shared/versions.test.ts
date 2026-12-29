import * as semver from 'semver'
import { describe, expect, it, vi } from 'vitest'
import {
  applyVersionPrefix,
  buildRangeCandidates,
  cleanRange,
  findHighestPatchVersion,
  findRangeTargetVersion,
  highestOverallVersion,
  isBreakingUpdate,
  isBreakingUpgrade,
  isSimpleVersionSpecifier,
  noteOn,
  parseCurrentVersion,
  parseVersions,
  partitionVersionsByReleaseAge,
  toComparableVersion,
} from '../../../src/shared/versions'

describe('version utils', () => {
  describe('parseVersions()', () => {
    it('has when the package last changed, where the document says so in text', () => {
      const changed = (modified: unknown) =>
        parseVersions(JSON.stringify({ modified, versions: { '1.0.0': {} } })).modified
      expect(changed('2026-01-02T03:04:05.000Z')).toBe('2026-01-02T03:04:05.000Z')
      for (const modified of [undefined, null, 1_700_000_000_000, {}]) {
        expect(changed(modified)).toBeUndefined()
      }
    })

    it('has the version that the registry calls latest', () => {
      const packument = (tags: unknown, ...versions: string[]) =>
        JSON.stringify({
          'dist-tags': tags,
          versions: Object.fromEntries(versions.map((version) => [version, {}])),
        })

      const tagged = parseVersions(packument({ next: '3.0.0', latest: '2.0.0' }, '2.0.0', '3.0.0'))
      expect(tagged.latestTag).toBe('2.0.0')
      expect(tagged.latestVersion).toBe('3.0.0')
      expect(parseVersions(packument({ latest: '2.0.0-rc.1' }, '2.0.0-rc.1')).latestTag).toBe(
        '2.0.0-rc.1'
      )
    })

    it.each([
      ['no tags', undefined],
      ['tags that are null', null],
      ['tags that are a text', 'latest'],
      ['tags that are a list', ['1.0.0']],
      ['other tags only', { next: '1.0.0' }],
      ['a tag on a version that does not exist', { latest: '9.9.9' }],
      ['a tag on what every object has', { latest: 'constructor' }],
      ['a tag that is no version', { latest: 'newest' }],
      ['a tag that is no text', { latest: 1 }],
      ['an empty tag', { latest: '' }],
    ])('has no latest tag with %s', (_, tags) => {
      const versions = { '1.0.0': {}, newest: {} }
      const result = parseVersions(JSON.stringify({ 'dist-tags': tags, versions }))
      expect(result.latestTag).toBeUndefined()
      expect(result.allVersions).toEqual(['1.0.0'])
    })

    it('has every deprecation message and Node.js range once, with the places of its versions', () => {
      const engines = (node: unknown) => ({ engines: { node } })
      const raw = JSON.stringify({
        versions: {
          '1.0.0': { deprecated: 'use 2.x', ...engines('>=14') },
          '1.1.0': { deprecated: 'use 2.x', ...engines('>=14') },
          '2.0.0': { deprecated: '  ', ...engines('>=18') },
          '2.1.0': { deprecated: false, ...engines(18) },
          '2.2.0': null,
          '2.3.0': { deprecated: 'use 2.x' },
          '3.0.0-beta.1': { deprecated: true, ...engines('>=20') },
          'not-a-version': { deprecated: 'x', ...engines('x') },
        },
      })

      const result = parseVersions(raw)
      expect(result.allVersions).toEqual(['2.3.0', '2.2.0', '2.1.0', '2.0.0', '1.1.0', '1.0.0'])
      // From the first to before the second, with the prereleases after the stable versions.
      expect(result.deprecations).toEqual([
        {
          text: 'use 2.x',
          runs: [
            [0, 1],
            [4, 6],
          ],
        },
        { text: 'This version is deprecated.', runs: [[6, 7]] },
      ])
      // Not those of prereleases: there can be thousands, and hardly anybody is offered one.
      expect(result.engines).toEqual([
        { text: '>=18', runs: [[3, 4]] },
        { text: '>=14', runs: [[4, 6]] },
      ])
      const said = (version: string) => [
        noteOn(result, 'deprecations', version),
        noteOn(result, 'engines', version),
      ]
      expect(said('2.3.0')).toEqual(['use 2.x', undefined])
      expect(said('2.2.0')).toEqual([undefined, undefined])
      expect(said('2.0.0')).toEqual([undefined, '>=18'])
      expect(said('1.1.0')).toEqual(['use 2.x', '>=14'])
      expect(said('1.0.0')).toEqual(['use 2.x', '>=14'])
      expect(said('3.0.0-beta.1')).toEqual(['This version is deprecated.', undefined])
      expect(said('4.0.0')).toEqual([undefined, undefined])
    })

    it('takes no more room for a thousand versions that say the same than for one', () => {
      const versions = Array.from({ length: 1000 }, (_, i) => [
        `1.${i}.0`,
        { engines: { node: '>=14' }, deprecated: 'use 2.x' },
      ])
      const { deprecations, engines } = parseVersions(
        JSON.stringify({ versions: Object.fromEntries(versions) })
      )
      expect(deprecations).toEqual([{ text: 'use 2.x', runs: [[0, 1000]] }])
      expect(engines).toEqual([{ text: '>=14', runs: [[0, 1000]] }])
    })

    it('has only versions that every package manager can read', () => {
      const most = '1.0.9007199254740991'
      const keys = ['010.0.0', '2.00.0', '2.0.01', '1.0.9007199254740992', `3.${'9'.repeat(20)}.0`]
      const raw = JSON.stringify({
        versions: Object.fromEntries([...keys, most, '1.0.0', '0.0.0'].map((one) => [one, {}])),
      })
      expect(parseVersions(raw)).toMatchObject({
        latestVersion: most,
        allVersions: [most, '1.0.0', '0.0.0'],
        prereleaseVersions: [],
      })
      expect(parseVersions('{"versions":{"01.0.0":{}}}').latestVersion).toBe('unknown')
    })

    it('takes words that every object knows for the channels, versions or tags they are', () => {
      const words = ['constructor', 'toString', 'hasOwnProperty', 'valueOf']
      const raw = `{"dist-tags":{"latest":"1.0.0-toString.1","__proto__":"1.0.0"},"versions":{${[
        ...words.map((word) => `1.0.0-${word}.1`),
        ...words,
        '__proto__',
      ]
        .map((key) => `"${key}":{"deprecated":"${key}"}`)
        .join()}}}`
      const result = parseVersions(raw)
      expect(result.prereleaseVersions).toEqual(
        ['valueOf', 'toString', 'hasOwnProperty', 'constructor'].map((word) => `1.0.0-${word}.1`)
      )
      expect(result.latestTag).toBe('1.0.0-toString.1')
      expect(noteOn(result, 'deprecations', '1.0.0-constructor.1')).toBe('1.0.0-constructor.1')
      expect(noteOn(result, 'deprecations', 'constructor')).toBeUndefined()
    })

    it('leaves the notes undefined when no version has one', () => {
      const raw = JSON.stringify({ versions: { '1.0.0': {}, '1.1.0': {} } })

      const result = parseVersions(raw)
      expect(result.latestVersion).toBe('1.1.0')
      expect(result.deprecations).toBeUndefined()
      expect(result.engines).toBeUndefined()
      expect(noteOn(result, 'engines', '1.1.0')).toBeUndefined()
      // The abbreviated packument has no `time` field.
      expect(result.publishTimes).toBeUndefined()
    })

    it('extracts publish times for tracked versions from a full packument', () => {
      const raw = JSON.stringify({
        versions: { '1.0.0': {}, '1.1.0': {} },
        time: {
          created: '2020-01-01T00:00:00.000Z',
          modified: '2024-01-02T00:00:00.000Z',
          '1.0.0': '2020-01-01T00:00:00.000Z',
          '1.1.0': '2024-01-02T00:00:00.000Z',
          '2.0.0-beta.1': '2024-06-01T00:00:00.000Z',
        },
      })

      const result = parseVersions(raw)
      // Only entries for versions in allVersions — no created/modified/prerelease keys.
      expect(result.publishTimes).toEqual({
        '1.0.0': '2020-01-01T00:00:00.000Z',
        '1.1.0': '2024-01-02T00:00:00.000Z',
      })
    })

    it('reports no publish times at all when no tracked version got a usable one', () => {
      // `time` was present but carried nothing we can use. An empty map would read as
      // "times available, nothing to hold" — the exact confusion the cooldown's
      // publishTimesAvailable diagnostic exists to prevent.
      const raw = JSON.stringify({
        versions: { '1.0.0': {}, '1.1.0': {} },
        time: { '1.0.0': 12345 },
      })

      expect(parseVersions(raw).publishTimes).toBeUndefined()
    })

    it('reports no publish times when `time` holds only created/modified', () => {
      const raw = JSON.stringify({
        versions: { '1.0.0': {} },
        time: { created: '2020-01-01T00:00:00.000Z', modified: '2024-01-01T00:00:00.000Z' },
      })

      expect(parseVersions(raw).publishTimes).toBeUndefined()
    })

    it('keeps prereleases out of allVersions but collects them separately, descending', () => {
      const raw = JSON.stringify({
        versions: {
          '0.19.5': {},
          '1.0.0-alpha.2': {},
          '1.0.0-beta.2': {},
          '1.0.0-beta.11': {},
          '1.0.0-rc.1': {},
          '1.0.0-rc.3': {},
          '16.0.0-preview.9': {},
          '16.0.0-preview.10': {},
        },
      })

      const result = parseVersions(raw)
      expect(result.allVersions).toEqual(['0.19.5'])
      expect(result.latestVersion).toBe('0.19.5')
      // Numeric identifiers compare numerically: beta.11 > beta.2, preview.10 > preview.9
      expect(result.prereleaseVersions).toEqual([
        '16.0.0-preview.10',
        '16.0.0-preview.9',
        '1.0.0-rc.3',
        '1.0.0-rc.1',
        '1.0.0-beta.11',
        '1.0.0-beta.2',
        '1.0.0-alpha.2',
      ])
    })

    it('orders versions as semver does, not as strings, and skips keys that are not versions', () => {
      const stable = ['1.9.0', '10.0.0', '1.10.0', '9.0.0', '1.10.1', '0.0.2']
      const prerelease = [
        '2.0.0-rc.10',
        '2.0.0-rc.9',
        '2.0.0-beta',
        '10.0.0-alpha.1',
        'v3.0.0-next.1',
      ]
      const raw = JSON.stringify({
        versions: Object.fromEntries(
          [...stable, ...prerelease, 'latest', '1.0', '1.0.0.0'].map((v) => [v, {}])
        ),
      })

      const result = parseVersions(raw)
      expect(result.allVersions).toEqual(['10.0.0', '9.0.0', '1.10.1', '1.10.0', '1.9.0', '0.0.2'])
      expect(result.allVersions).toEqual([...stable].sort(semver.rcompare))
      expect(result.prereleaseVersions).toEqual([...prerelease].sort(semver.rcompare))
      expect(result.latestVersion).toBe('10.0.0')
    })

    it('excludes build-metadata versions from both lists', () => {
      const raw = JSON.stringify({
        versions: { '1.0.0': {}, '1.0.1+build.5': {}, '1.0.2-rc.1+build.6': {} },
      })

      const result = parseVersions(raw)
      expect(result.allVersions).toEqual(['1.0.0'])
      // 1.0.2-rc.1+build.6 is a valid prerelease — build metadata is ignored by semver
      expect(result.prereleaseVersions).toEqual(['1.0.2-rc.1+build.6'])
    })

    it('falls back to the highest prerelease for prerelease-only packages', () => {
      const raw = JSON.stringify({
        versions: {
          '1.0.0-beta.1': { engines: { node: '>=20' } },
          '1.0.0-rc.2': { deprecated: 'rc line abandoned', engines: { node: '>=22' } },
        },
      })

      const result = parseVersions(raw)
      expect(result.latestVersion).toBe('1.0.0-rc.2')
      expect(result.allVersions).toEqual([])
      expect(noteOn(result, 'deprecations', '1.0.0-rc.2')).toBe('rc line abandoned')
      // There is nothing else to run, so here the Node.js ranges of prereleases count.
      expect(noteOn(result, 'engines', '1.0.0-rc.2')).toBe('>=22')
    })
  })

  describe('partitionVersionsByReleaseAge()', () => {
    const NOW = Date.parse('2026-07-06T12:00:00.000Z')
    const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString()

    it('withholds versions younger than the cooldown window, with their timestamps', () => {
      const times = {
        '1.0.0': minutesAgo(10_000),
        '1.1.0': minutesAgo(100),
        '1.2.0': minutesAgo(5),
      }

      const result = partitionVersionsByReleaseAge(['1.2.0', '1.1.0', '1.0.0'], times, 60, NOW)

      expect(result.eligible).toEqual(['1.1.0', '1.0.0'])
      // The timestamp travels with the withheld version so reporting never re-looks it up.
      expect(result.withheld).toEqual([{ version: '1.2.0', publishedAt: minutesAgo(5) }])
    })

    it('treats a version published exactly at the cutoff as eligible', () => {
      const times = { '1.0.0': minutesAgo(60) }

      const result = partitionVersionsByReleaseAge(['1.0.0'], times, 60, NOW)

      expect(result.eligible).toEqual(['1.0.0'])
      expect(result.withheld).toEqual([])
    })

    it('is a no-op when the registry exposes no publish times', () => {
      // Fail open: acting on absent evidence would hide every version.
      const result = partitionVersionsByReleaseAge(['1.0.0', '2.0.0'], undefined, 10_000, NOW)

      expect(result.eligible).toEqual(['1.0.0', '2.0.0'])
      expect(result.withheld).toEqual([])
    })

    it('keeps versions with a missing or unparsable timestamp eligible', () => {
      const times = { '1.0.0': 'not-a-date', '1.2.0': minutesAgo(5) }

      const result = partitionVersionsByReleaseAge(['1.2.0', '1.1.0', '1.0.0'], times, 60, NOW)

      expect(result.eligible).toEqual(['1.1.0', '1.0.0'])
      expect(result.withheld).toEqual([{ version: '1.2.0', publishedAt: minutesAgo(5) }])
    })

    it('keeps everything when the window is zero', () => {
      const times = { '1.0.0': minutesAgo(0) }

      const result = partitionVersionsByReleaseAge(['1.0.0'], times, 0, NOW)

      expect(result.eligible).toEqual(['1.0.0'])
      expect(result.withheld).toEqual([])
    })
  })

  describe('parseCurrentVersion()', () => {
    it('reads each specifier once, also one that pins nothing', () => {
      expect(parseCurrentVersion('^7.6.5')).toBe(parseCurrentVersion('^7.6.5'))
      expect(parseCurrentVersion('*')).toBeNull()
      expect(parseCurrentVersion('*')).toBeNull()
    })

    it('preserves prerelease tags on bare versions', () => {
      expect(parseCurrentVersion('1.0.0-beta.2')?.version).toBe('1.0.0-beta.2')
      expect(parseCurrentVersion('16.0.0-preview.9')?.version).toBe('16.0.0-preview.9')
    })

    it('preserves prerelease tags behind range prefixes (coerce would strip them)', () => {
      expect(parseCurrentVersion('^1.0.0-beta.2')?.version).toBe('1.0.0-beta.2')
      expect(parseCurrentVersion('~1.0.0-rc.3')?.version).toBe('1.0.0-rc.3')
    })

    it('resolves plain ranges to their minimum version', () => {
      expect(parseCurrentVersion('^1.2.0')?.version).toBe('1.2.0')
      expect(parseCurrentVersion('~2.5.3')?.version).toBe('2.5.3')
    })

    it('falls back to coerce for loose input and null for garbage', () => {
      expect(parseCurrentVersion('v2')?.version).toBe('2.0.0')
      expect(parseCurrentVersion('invalid')).toBeNull()
      expect(parseCurrentVersion('workspace:*')).toBeNull()
    })

    it('returns null for pure wildcards instead of resolving them to 0.0.0', () => {
      // minVersion('x') is 0.0.0 — resolving these would flag every wildcard
      // dep as outdated and write invalid specifiers like 'x2.5.1' on apply.
      expect(parseCurrentVersion('x')).toBeNull()
      expect(parseCurrentVersion('X')).toBeNull()
      expect(parseCurrentVersion('x.x')).toBeNull()
      expect(parseCurrentVersion('*')).toBeNull()
      expect(parseCurrentVersion('')).toBeNull()
      expect(parseCurrentVersion('  ')).toBeNull()
      // Partial wildcards still resolve like before
      expect(parseCurrentVersion('1.x')?.version).toBe('1.0.0')
    })
  })

  describe('isSimpleVersionSpecifier()', () => {
    it('accepts one full version behind ^, ~, >=, = or nothing', () => {
      for (const spec of [
        '1.2.3',
        '^1.2.3',
        '~1.2.3',
        '>=1.2.3',
        '=1.2.3',
        'v1.2.3',
        '^v1.2.3',
        '^1.0.0-beta.2',
        '~16.0.0-preview.9',
        '1.2.3+build.5',
      ]) {
        expect(isSimpleVersionSpecifier(spec), spec).toBe(true)
      }
    })

    it('rejects compound, hyphen, partial and x-ranges', () => {
      for (const spec of [
        '^17.0.0 || ^18.0.0',
        '^1.0.0||^2.0.0',
        '>=1.2.0 <2.0.0',
        '1.2.0 - 1.4.0',
        '1.x',
        '1.2',
        '^1',
        '~1.2',
        '*',
        'x',
        '',
      ]) {
        expect(isSimpleVersionSpecifier(spec), spec).toBe(false)
      }
    })

    it('rejects operators whose meaning a new version would change', () => {
      // '>2.0.0' excludes 2.0.0 itself; '<' and '<=' are ceilings, not floors.
      for (const spec of ['>1.2.3', '<2.0.0', '<=1.2.3', '~>1.2.3']) {
        expect(isSimpleVersionSpecifier(spec), spec).toBe(false)
      }
    })

    it('rejects tags, protocols, git refs and paths', () => {
      for (const spec of [
        'latest',
        'workspace:^1.2.3',
        'catalog:',
        'npm:real-pkg@^1.0.0',
        'patch:lodash@npm%3A4.17.21#./p.patch',
        'jsr:@std/fs@1.0.0',
        'portal:../x',
        'exec:./gen.js',
        'link:../x',
        'file:../x',
        'user/repo#v1.2.3',
        'github:user/repo#v1.2.3',
        'git+https://github.com/user/repo.git#v1.2.3',
        'ssh://git@github.com/user/repo.git#v1.2.3',
        'git@github.com:user/repo.git#v1.2.3',
        'https://example.com/pkg-1.2.3.tgz',
        '../pkg',
        './pkg',
      ]) {
        expect(isSimpleVersionSpecifier(spec), spec).toBe(false)
      }
    })

    it('rejects stray whitespace and invalid versions', () => {
      for (const spec of [' ^1.2.3', '^ 1.2.3', '1.2.3 ', '01.2.3', '1.2.3-']) {
        expect(isSimpleVersionSpecifier(spec), spec).toBe(false)
      }
    })
  })

  describe('buildRangeCandidates()', () => {
    const stable = ['1.1.0', '1.0.1', '1.0.0', '0.19.5']
    const prereleases = ['1.1.0-alpha.1', '1.0.0-rc.3', '1.0.0-beta.2', '1.0.0-alpha.2']

    it('returns the stable list untouched for a stable current version', () => {
      const current = parseCurrentVersion('^1.0.0')
      expect(buildRangeCandidates(current, stable, prereleases)).toBe(stable)
    })

    it('merges same-tuple prereleases for a prerelease current version, descending', () => {
      const current = parseCurrentVersion('^1.0.0-beta.2')
      expect(buildRangeCandidates(current, stable, prereleases)).toEqual([
        '1.1.0',
        '1.0.1',
        '1.0.0',
        '1.0.0-rc.3',
        '1.0.0-beta.2',
        '1.0.0-alpha.2',
        '0.19.5',
      ])
    })

    it('excludes prereleases from other tuples (^1.0.0-beta.2 never resolves 1.1.0-alpha.1)', () => {
      const current = parseCurrentVersion('1.0.0-beta.2')
      const result = buildRangeCandidates(current, stable, prereleases)
      expect(result).not.toContain('1.1.0-alpha.1')
    })

    it('handles a null current and missing prerelease list', () => {
      expect(buildRangeCandidates(null, stable, prereleases)).toBe(stable)
      expect(buildRangeCandidates(parseCurrentVersion('1.0.0-beta.2'), stable)).toBe(stable)
      expect(buildRangeCandidates(parseCurrentVersion('2.0.0-beta.1'), stable, prereleases)).toBe(
        stable
      )
    })
  })

  describe('highestOverallVersion()', () => {
    it('prefers the newer of the two list heads', () => {
      expect(highestOverallVersion(['0.19.5'], ['1.0.0-rc.3'])).toBe('1.0.0-rc.3')
      expect(highestOverallVersion(['1.0.0'], ['1.0.0-rc.3'])).toBe('1.0.0')
      expect(highestOverallVersion(['2.0.0'], ['1.0.0-rc.3'])).toBe('2.0.0')
    })

    it('handles one-sided and empty inputs', () => {
      expect(highestOverallVersion([], ['1.0.0-rc.3'])).toBe('1.0.0-rc.3')
      expect(highestOverallVersion(['1.0.0'])).toBe('1.0.0')
      expect(highestOverallVersion([], [])).toBeNull()
      expect(highestOverallVersion([])).toBeNull()
    })
  })

  describe('findRangeTargetVersion()', () => {
    const allVersions = [
      '3.0.0',
      '2.1.0',
      '2.0.0',
      '1.2.5',
      '1.2.0',
      '1.1.0',
      '1.0.2',
      '1.0.1',
      '1.0.0',
    ]

    it('should find the newest version in the same major', () => {
      const result = findRangeTargetVersion('1.0.0', allVersions)
      // The newest patch of the highest minor, not 1.2.0
      expect(result).toBe('1.2.5')
    })

    it('should find the newest version when multiple minors exist', () => {
      const result = findRangeTargetVersion('1.0.5', allVersions)
      expect(result).toBe('1.2.5')
    })

    it('should fallback to patch updates when no minor updates available', () => {
      const result = findRangeTargetVersion('1.2.0', allVersions)
      expect(result).toBe('1.2.5')
    })

    it('should return null when no updates available', () => {
      const result = findRangeTargetVersion('1.2.5', allVersions)
      expect(result).toBeNull()
    })

    it('should not cross major version boundaries', () => {
      const result = findRangeTargetVersion('1.5.0', allVersions)
      expect(result).toBeNull()
    })

    it('should handle version prefixes', () => {
      const result = findRangeTargetVersion('^1.0.0', allVersions)
      expect(result).toBe('1.2.5')
    })

    it('should handle invalid versions', () => {
      const result = findRangeTargetVersion('invalid', allVersions)
      expect(result).toBeNull()
    })

    it('should skip invalid versions in the array', () => {
      const versionsWithInvalid = ['1.2.0', 'invalid', '1.1.0', 'also-invalid', '1.0.0']
      const result = findRangeTargetVersion('1.0.0', versionsWithInvalid)
      // Returns highest minor version (1.2.0)
      expect(result).toBe('1.2.0')
    })

    it('should return null for empty allVersions array', () => {
      expect(findRangeTargetVersion('1.0.0', [])).toBeNull()
    })

    it('should pick the highest patch among multiple patch candidates', () => {
      // No minor bump available, 1.0.1, 1.0.2, 1.0.3 all qualify — should return 1.0.3
      expect(findRangeTargetVersion('1.0.0', ['2.0.0', '1.0.3', '1.0.2', '1.0.1'])).toBe('1.0.3')
    })

    it('should prefer a minor bump over an available patch update', () => {
      // Both 1.0.5 (patch) and 1.1.0 (minor) are available — minor wins
      expect(findRangeTargetVersion('1.0.0', ['2.0.0', '1.1.0', '1.0.5'])).toBe('1.1.0')
    })

    it('should not return a lower version when already on latest within major', () => {
      expect(findRangeTargetVersion('1.2.5', ['2.0.0', '1.2.3', '1.0.0'])).toBeNull()
    })

    it('offers a newer same-tuple prerelease to a prerelease install', () => {
      expect(findRangeTargetVersion('1.0.0-beta.2', ['1.0.0-rc.3', '1.0.0-beta.2', '0.19.5'])).toBe(
        '1.0.0-rc.3'
      )
      expect(
        findRangeTargetVersion('^16.0.0-preview.9', ['16.0.0-preview.10', '16.0.0-preview.9'])
      ).toBe('16.0.0-preview.10')
    })

    it('prefers the stable release over a prerelease of the same tuple', () => {
      expect(findRangeTargetVersion('1.0.0-beta.2', ['1.0.0', '1.0.0-rc.3', '1.0.0-beta.2'])).toBe(
        '1.0.0'
      )
    })

    it('prefers a stable minor bump over a same-tuple prerelease', () => {
      expect(findRangeTargetVersion('1.0.0-beta.2', ['1.1.0', '1.0.0-rc.3', '1.0.0-beta.2'])).toBe(
        '1.1.0'
      )
    })

    it('returns null when the prerelease install is already the newest candidate', () => {
      expect(findRangeTargetVersion('1.0.0-rc.3', ['1.0.0-rc.3', '1.0.0-beta.2'])).toBeNull()
    })

    it('never offers a prerelease to a stable install, even if one leaks into the list', () => {
      expect(findRangeTargetVersion('1.0.0', ['1.1.0-beta.1', '1.0.0'])).toBeNull()
      expect(findRangeTargetVersion('1.0.0', ['1.0.1-rc.1', '1.0.0'])).toBeNull()
      expect(findRangeTargetVersion('1.0.0', ['1.1.0-beta.1', '1.0.5', '1.0.0'])).toBe('1.0.5')
    })
  })

  describe('range target follows the specifier operator', () => {
    // The newest first, as every list is.
    const STABLE = [
      '2.0.0',
      '1.9.0',
      '1.3.0',
      '1.2.9',
      '1.2.3',
      '0.9.1',
      '0.3.0',
      '0.2.9',
      '0.2.3',
      '0.0.5',
      '0.0.3',
    ]
    it.each([
      // ^ with major >= 1: newest in the same major
      ['^1.2.3', '1.9.0'],
      ['^v1.2.3', '1.9.0'],
      ['^1.9.0', null],
      // ^0.y.z: newest in the same 0.y minor — a new 0.y is breaking
      ['^0.2.3', '0.2.9'],
      ['^0.2.9', null],
      // ^0.0.z: nothing is in range beyond itself
      ['^0.0.3', null],
      // ~: newest in the same major.minor
      ['~1.2.3', '1.2.9'],
      ['~v1.2.3', '1.2.9'],
      ['~0.2.3', '0.2.9'],
      ['~0.0.3', '0.0.5'],
      ['~1.2.9', null],
      // exact pins and >=: as far as ^ would go, so never onto a breaking version
      ['1.2.3', '1.9.0'],
      ['=1.2.3', '1.9.0'],
      ['v1.2.3', '1.9.0'],
      ['>=1.2.3', '1.9.0'],
      ['1.9.0', null],
      ['0.2.3', '0.2.9'],
      ['=0.2.3', '0.2.9'],
      ['v0.2.3', '0.2.9'],
      ['>=0.2.3', '0.2.9'],
      ['0.2.9', null],
      ['0.0.3', null],
      ['=0.0.3', null],
      ['>=0.0.3', null],
    ])('%s → %s', (specifier, expected) => {
      expect(findRangeTargetVersion(specifier, STABLE)).toBe(expected)
    })

    it('never takes a breaking version, except one of 0.0.x that ~ allows', () => {
      const breaks = (specifier: string, version: string) =>
        isBreakingUpdate(parseCurrentVersion(specifier) as semver.SemVer, version)
      for (const installed of STABLE) {
        for (const operator of ['', '=', '>=', '^', '~']) {
          const specifier = operator + installed
          for (const find of [findRangeTargetVersion, findHighestPatchVersion]) {
            const target = find(specifier, STABLE)
            if (target === null || specifier === '~0.0.3') continue
            expect(breaks(specifier, target), `${specifier} → ${target}`).toBe(false)
          }
        }
      }
    })

    it.each([
      ['~0.0.3', null],
      ['0.0.3', null],
      ['~0.2.3', '0.2.9'],
      ['0.2.3', '0.2.9'],
      ['~1.2.3', '1.2.9'],
      ['1.2.3', '1.9.0'],
    ])('%s → %s when breaking versions are held back', (specifier, expected) => {
      expect(findRangeTargetVersion(specifier, STABLE, true)).toBe(expected)
    })

    it.each([
      // Candidate pools shaped like buildRangeCandidates output: stable + same-tuple prereleases.
      ['^1.0.0-beta.2', ['2.0.0', '1.4.0', '1.0.0', '1.0.0-rc.3', '1.0.0-beta.2'], '1.4.0'],
      ['^1.0.0-beta.2', ['1.0.0-rc.3', '1.0.0-beta.2', '0.19.5'], '1.0.0-rc.3'],
      ['~1.0.0-beta.2', ['2.0.0', '1.4.0', '1.0.0', '1.0.0-rc.3', '1.0.0-beta.2'], '1.0.0'],
      ['^0.2.0-beta.1', ['0.3.0', '0.2.5', '0.2.0', '0.2.0-rc.1', '0.2.0-beta.1'], '0.2.5'],
      ['^0.0.3-beta.1', ['0.0.4', '0.0.3', '0.0.3-rc.1', '0.0.3-beta.1'], '0.0.3'],
      ['1.0.0-beta.2', ['2.0.0', '1.4.0', '1.0.0-rc.3', '1.0.0-beta.2'], '1.4.0'],
      ['>=1.0.0-beta.2', ['2.0.0', '1.4.0', '1.0.0-rc.3', '1.0.0-beta.2'], '1.4.0'],
    ])('%s over %j → %s (prerelease install)', (specifier, candidates, expected) => {
      expect(findRangeTargetVersion(specifier, candidates)).toBe(expected)
    })
  })

  describe('the range and patch targets of a sorted list', () => {
    /** The way that looks at every entry, which needs no order. */
    const byLookingAtAll = (specifier: string, versions: string[], ceiling: string) => {
      const installed = parseCurrentVersion(specifier) as semver.SemVer
      let best: string | null = null
      for (const version of versions) {
        if (!semver.valid(version)) continue
        if (installed.prerelease.length === 0 && semver.prerelease(version)) continue
        const isInReach = semver.gt(version, installed) && semver.lt(version, ceiling)
        if (isInReach && (best === null || semver.gt(version, best))) best = version
      }
      return best
    }
    /** The first version that the operator doesn't allow, without and with `holdBreaking`. */
    const ceilingOf = (specifier: string, holdBreaking: boolean) => {
      const { major, minor, patch } = parseCurrentVersion(specifier) as semver.SemVer
      const breaking =
        major > 0 ? `${major + 1}.0.0-0` : minor > 0 ? `0.${minor + 1}.0-0` : `0.0.${patch + 1}-0`
      if (!specifier.startsWith('~')) return breaking
      const nextMinor = `${major}.${minor + 1}.0-0`
      return holdBreaking && semver.lt(breaking, nextMinor) ? breaking : nextMinor
    }

    it('are what looking at every entry finds, for thousands of lists and ranges', () => {
      let seed = 20261229
      const below = (limit: number) => {
        seed = (seed * 48271) % 2147483647
        return seed % limit
      }
      const oneOf = <T>(all: T[]) => all[below(all.length)]
      const core = () => `${below(3)}.${below(4)}.${below(4)}`
      const version = () =>
        core() +
        oneOf(['', '', '', '-0', '-alpha.1', '-beta.2', '-beta.10', '-rc.1']) +
        oneOf(['', '', '+a', '+b'])
      let found = 0
      for (let run = 0; run < 4000; run++) {
        const versions = Array.from({ length: below(25) }, version).sort(semver.rcompare)
        // Some that semver can't read, anywhere.
        while (below(4) === 0) versions.splice(below(versions.length + 1), 0, 'not-a-version')
        const specifier =
          oneOf(['', '^', '~', '>=', '=', 'v']) + core() + oneOf(['', '', '-beta.2'])
        const holdBreaking = below(2) === 0
        const ceiling = ceilingOf(specifier, holdBreaking)
        const installed = parseCurrentVersion(specifier) as semver.SemVer
        const nextMinor = `${installed.major}.${installed.minor + 1}.0-0`
        const range = byLookingAtAll(specifier, versions, ceiling)
        const patch = byLookingAtAll(
          specifier,
          versions,
          semver.lt(ceiling, nextMinor) ? ceiling : nextMinor
        )
        const where = JSON.stringify({ run, specifier, holdBreaking, versions })
        expect(findRangeTargetVersion(specifier, versions, holdBreaking), where).toBe(range)
        expect(findHighestPatchVersion(specifier, versions, holdBreaking), where).toBe(patch)
        if (range) found++
      }
      // Not a comparison of nothing with nothing.
      expect(found).toBeGreaterThan(1000)
    })

    it('are found without reading a long list, also below many newer versions', () => {
      const thousands = Array.from({ length: 10_000 }, (_, i) => `${10_000 - i}.0.0`)
      const reads = vi.spyOn(semver.SemVer.prototype, 'compare')
      expect(findRangeTargetVersion('^5.0.0', [...thousands.slice(0, -5), '5.1.0', '5.0.0'])).toBe(
        '5.1.0'
      )
      expect(reads.mock.calls.length).toBeLessThan(100)
      reads.mockRestore()
    })
  })

  describe('isBreakingUpdate()', () => {
    it.each([
      ['1.2.3', '2.0.0', true],
      ['1.2.3', '2.0.0-alpha.1', true],
      ['1.2.3', '1.9.0', false],
      ['0.2.3', '1.0.0', true],
      ['0.2.3', '0.3.0', true],
      ['0.2.3', '0.2.9', false],
      ['0.0.3', '0.0.4', true],
      ['0.0.3', '0.0.3', false],
      ['1.0.0-beta.2', '1.1.0-alpha.1', false],
      ['0.2.0-beta.1', '0.3.0-alpha.1', true],
    ] as const)('%s → %s: %s', (installed, version, expected) => {
      expect(isBreakingUpdate(semver.parse(installed) as semver.SemVer, version)).toBe(expected)
    })
  })

  describe('isBreakingUpgrade()', () => {
    it.each([
      ['~1.2.3', '1.9.0', false],
      ['~1.2.3', '~2.0.0', true],
      ['0.2.3', '0.2.9', false],
      ['0.2.3', '0.3.0', true],
      ['~0.0.3', '0.0.5', true],
      ['^1.0.0-beta.2', '^1.0.0-rc.1', false],
      ['*', '2.0.0', false],
      ['1.0.0', 'unknown', false],
    ] as const)('%s → %s: %s', (from, to, expected) => {
      expect(isBreakingUpgrade(from, to)).toBe(expected)
    })
  })

  describe('findHighestPatchVersion()', () => {
    it('stays inside a ^0.0.z range, which allows no newer patch', () => {
      expect(findHighestPatchVersion('^0.0.3', ['0.0.5', '0.0.4', '0.0.3'])).toBeNull()
      expect(findHighestPatchVersion('~0.0.3', ['0.0.5', '0.0.4', '0.0.3'])).toBe('0.0.5')
      expect(findHighestPatchVersion('~0.0.3', ['0.0.5', '0.0.4', '0.0.3'], true)).toBeNull()
      expect(findHighestPatchVersion('0.0.3', ['0.0.5', '0.0.4', '0.0.3'])).toBeNull()
      expect(findHighestPatchVersion('^0.0.3-beta.1', ['0.0.4', '0.0.3', '0.0.3-rc.1'])).toBe(
        '0.0.3'
      )
    })

    it('returns the highest patch in the same major.minor line', () => {
      expect(findHighestPatchVersion('1.0.0', ['2.0.0', '1.0.3', '1.0.2', '1.0.1'])).toBe('1.0.3')
    })

    it('never crosses a minor or major boundary', () => {
      // Only minor/major updates exist — a patch policy must not take them.
      expect(findHighestPatchVersion('1.0.2', ['2.0.0', '1.2.5', '1.1.0', '1.0.0'])).toBeNull()
    })

    it('handles range prefixes on the installed version', () => {
      expect(findHighestPatchVersion('^1.0.0', ['1.1.0', '1.0.1'])).toBe('1.0.1')
    })

    it('returns null for an uncoercible installed version', () => {
      expect(findHighestPatchVersion('invalid', ['1.0.1'])).toBeNull()
    })

    it('skips invalid versions in the array', () => {
      expect(findHighestPatchVersion('1.0.0', ['not-a-version', '1.0.2'])).toBe('1.0.2')
    })

    it('returns null for an empty array', () => {
      expect(findHighestPatchVersion('1.0.0', [])).toBeNull()
    })

    it('ranks prereleases natively for a prerelease install (beta < rc < final)', () => {
      expect(findHighestPatchVersion('1.0.0-beta.2', ['1.0.0-rc.3', '1.0.0-beta.2'])).toBe(
        '1.0.0-rc.3'
      )
      expect(findHighestPatchVersion('1.0.0-beta.2', ['1.0.0', '1.0.0-rc.3'])).toBe('1.0.0')
      expect(
        findHighestPatchVersion('16.0.0-preview.9', ['16.0.0-preview.10', '16.0.0-preview.9'])
      ).toBe('16.0.0-preview.10')
    })

    it('does not offer an older or equal prerelease', () => {
      expect(findHighestPatchVersion('1.0.0-rc.3', ['1.0.0-rc.3', '1.0.0-beta.2'])).toBeNull()
    })

    it('never offers a prerelease to a stable install', () => {
      expect(findHighestPatchVersion('1.0.0', ['1.0.1-rc.1', '1.0.0'])).toBeNull()
      expect(findHighestPatchVersion('1.0.0', ['1.0.1', '1.0.1-rc.1'])).toBe('1.0.1')
    })
  })
})

describe('version identity helpers', () => {
  it('toComparableVersion normalizes valid and coercible versions', () => {
    expect(toComparableVersion('1.2.3')).toBe('1.2.3')
    expect(toComparableVersion('^1.2.3')).toBe('1.2.3')
    expect(toComparableVersion('v2')).toBe('2.0.0')
  })

  it('toComparableVersion returns null for garbage', () => {
    expect(toComparableVersion('workspace:*')).toBeNull()
  })
})

describe('cleanRange()', () => {
  it('gives a range back on one line, and nothing else', () => {
    expect(cleanRange(' >=18\n  ||  ^16.4.0 ')).toBe('>=18 || ^16.4.0')
    expect(cleanRange('<1.2.0')).toBe('<1.2.0')
    for (const text of ['', ' ', 'node >=18', '>=18 # run x', '>=18 `x`', '>=18\u200b', 'latest']) {
      expect(cleanRange(text), text).toBeUndefined()
    }
  })
})

describe('invalid version tolerance', () => {
  it('findRangeTargetVersion skips invalid versions in the patch fallback pass', () => {
    expect(findRangeTargetVersion('1.0.0', ['garbage', '1.0.5'])).toBe('1.0.5')
  })

  it('parseVersions handles a packument without a versions field', () => {
    const result = parseVersions('{}')
    expect(result.latestVersion).toBe('unknown')
    expect(result.allVersions).toEqual([])
  })

  it('applyVersionPrefix leaves an unprefixed specifier bare', () => {
    expect(applyVersionPrefix('1.2.3', '2.0.0')).toBe('2.0.0')
    expect(applyVersionPrefix('^1.2.3', '2.0.0')).toBe('^2.0.0')
  })
})
