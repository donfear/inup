import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchVulnerabilitiesPerVersion,
  KnownAdvisories,
  remainingQuestions,
  summarizeVulnerabilities,
  upgradeClears,
  versionsInQuestion,
} from '../../../../src/features/audit'
import type { PackageInfo } from '../../../../src/shared/types'
import {
  type AdvisoryEndpointOptions,
  advisoryEndpoint,
  type Hole,
} from '../../../helpers/advisory-endpoint'

describe('upgradeClears', () => {
  it('reports a fix when the target escapes the affected range', () => {
    expect(upgradeClears('^0.27.0', '1.16.1', '<1.0.0')).toBe(true)
    expect(upgradeClears('1.4.0', '2.0.0', '>=0.1.0 <1.5.0')).toBe(true)
  })

  it('reports no fix when the target is still in the affected range', () => {
    expect(upgradeClears('^0.27.0', '0.27.2', '<1.0.0')).toBe(false)
    expect(upgradeClears('^0.27.0', '1.0.0', '>=0.0.1')).toBe(false)
  })

  it('is conservative: an unparseable version or range is NOT a fix', () => {
    expect(upgradeClears('^0.27.0', 'not-a-version', '<1.0.0')).toBe(false)
    expect(upgradeClears('latest', '1.0.0', '<1.0.0')).toBe(false)
    expect(upgradeClears('^0.27.0', '1.0.0', 'definitely-not-a-range')).toBe(false)
  })

  it('coerces loose target versions (prefixes) before comparing', () => {
    expect(upgradeClears('^0.27.0', '^1.16.1', '<1.0.0')).toBe(true)
  })

  it('does not take a declared prerelease for its release', () => {
    expect(upgradeClears('^1.0.0-beta.2', '^1.0.0-beta.2', '<1.0.0')).toBe(false)
  })

  it('never takes an older version, or the installed one, for a fix', () => {
    // 1.0.2 is not affected, but nobody upgrades to it from 2.0.0.
    expect(upgradeClears('~2.0.0', '1.0.2', '>=2.0.0 <3.0.1')).toBe(false)
    expect(upgradeClears('~2.0.0', '~2.0.0', '<1.0.0')).toBe(false)
  })
})

const axios: PackageInfo = {
  name: 'axios',
  currentVersion: '^0.27.0',
  rangeVersion: '0.27.2',
  latestVersion: '1.16.1',
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: true,
  hasRangeUpdate: true,
  hasMajorUpdate: true,
}

describe('versionsInQuestion', () => {
  it('has the installed and the written version, both targets and what the cooldown holds', () => {
    const heldUpgrades = [{ version: '1.16.2' }, { version: '2.0.0' }] as never
    expect(versionsInQuestion({ ...axios, applied: '^0.27.2', heldUpgrades }, '0.27.1')).toEqual([
      '0.27.1',
      '^0.27.2',
      '0.27.2',
      '1.16.1',
      '1.16.2',
      '2.0.0',
    ])
    expect(versionsInQuestion(axios, undefined)).toEqual(['0.27.2', '1.16.1'])
  })
})

describe('summarizeVulnerabilities', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** As a run does it: the declared versions first, then everything else the report is about. */
  const summarize = async (
    packages: PackageInfo[],
    holes: Record<string, Hole[]>,
    installed = new Map<PackageInfo, string | undefined>(),
    options?: AdvisoryEndpointOptions
  ) => {
    const endpoint = advisoryEndpoint(holes, options)
    asked = endpoint.asked
    vi.stubGlobal('fetch', endpoint.fetch)
    const declared = packages.map(({ name, currentVersion }) => ({ name, version: currentVersion }))
    const known = new KnownAdvisories(declared, await fetchVulnerabilitiesPerVersion(declared))
    await known.ask(
      packages.map((pkg) => ({
        name: pkg.name,
        versions: versionsInQuestion(pkg, installed.get(pkg)),
      }))
    )
    await known.ask(remainingQuestions(packages, known, installed))
    return summarizeVulnerabilities(packages, known, installed)
  }
  /** The body of each request of the last call. */
  let asked: Array<Record<string, string[]>> = []
  const hole = (ghsa: string, severity: string, ranges: Record<number, string>): Hole => ({
    ghsa,
    severity,
    ranges,
  })

  it('is empty without packages, or without advisories', async () => {
    expect((await summarize([], {})).size).toBe(0)
    expect((await summarize([axios], {})).size).toBe(0)
  })

  it('says of each advisory and of the whole which target fixes it', async () => {
    const result = await summarize([axios], {
      axios: [hole('A', 'moderate', { 2: '>=0.0.1' }), hole('B', 'high', { 1: '<1.0.0' })],
    })
    expect(result.get(axios)).toEqual({
      count: 2,
      highestSeverity: 'high',
      // One of them affects every target, so neither is a complete fix.
      fixedByRange: false,
      fixedByLatest: false,
      advisories: [
        {
          id: 1,
          title: 'B',
          severity: 'high',
          url: 'https://github.com/advisories/B',
          vulnerableVersions: '<1.0.0',
          fixedByRange: false,
          fixedByLatest: true,
        },
        expect.objectContaining({ id: 2, fixedByRange: false, fixedByLatest: false }),
      ],
    })
  })

  it('calls a target no fix when it has another advisory', async () => {
    const result = await summarize([axios], {
      axios: [hole('A', 'high', { 1: '<0.27.1' }), hole('B', 'high', { 2: '>=0.27.1 <1.0.0' })],
    })
    expect(result.get(axios)).toMatchObject({
      count: 1,
      fixedByRange: false,
      fixedByLatest: true,
      advisories: [{ title: 'A', fixedByRange: true, fixedByLatest: true }],
    })
  })

  it('names the fix that the cooldown holds back, for a package with nothing on offer', async () => {
    const onHold: PackageInfo = {
      ...axios,
      currentVersion: '^1.0.0',
      rangeVersion: '^1.0.0',
      latestVersion: '1.0.0',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      heldUpgrades: [{ version: '1.0.1', takeEarly: 'add it' }] as never,
    }
    const fixed = await summarize([onHold], { axios: [hole('A', 'critical', { 1: '<1.0.1' })] })
    expect(fixed.get(onHold)).toMatchObject({
      fixedByRange: false,
      fixedByLatest: false,
      heldFix: { version: '1.0.1', clears: 1 },
    })
    const open = await summarize([onHold], { axios: [hole('A', 'critical', { 1: '<2.0.0' })] })
    expect(open.get(onHold)).not.toHaveProperty('heldFix')
  })

  describe('with a fix that the cooldown holds back', () => {
    const waiting: PackageInfo = {
      ...axios,
      currentVersion: '^1.0.0',
      rangeVersion: '^1.0.0',
      latestVersion: '1.0.0',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      heldUpgrades: ['1.0.1', '1.0.3'].map((version) => ({ version, takeEarly: '' })) as never,
    }

    it('names none older than the installed version', async () => {
      const holes = { axios: [hole('A', 'high', { 1: '1.0.0', 2: '1.0.2' })] }
      const before = await summarize([waiting], holes)
      expect(before.get(waiting)?.heldFix).toMatchObject({ version: '1.0.1' })
      const after = await summarize([waiting], holes, new Map([[waiting, '1.0.2']]))
      expect(after.get(waiting)?.heldFix).toMatchObject({ version: '1.0.3' })
    })

    it('names none once the major that was written does as much', async () => {
      const major = { ...waiting, latestVersion: '2.0.0', isOutdated: true, hasMajorUpdate: true }
      const written = { ...major, applied: '^2.0.0' }
      const fixed = { axios: [hole('A', 'high', { 1: '1.0.0' })] }
      expect((await summarize([major], fixed)).get(major)).toHaveProperty('heldFix')
      expect((await summarize([written], fixed)).get(written)).not.toHaveProperty('heldFix')
      // Neither does it fix the other one, which is no reason to go back to 1.0.1.
      const both = { axios: [...fixed.axios, hole('B', 'low', { 2: '>=1.0.0' })] }
      expect((await summarize([major], both)).get(major)?.heldFix).toMatchObject({ clears: 1 })
      expect((await summarize([written], both)).get(written)).not.toHaveProperty('heldFix')
    })

    it('names none once the patch that was written does as much, though the newest does not', async () => {
      const minor = { ...waiting, rangeVersion: '1.2.0', isOutdated: true, hasRangeUpdate: true }
      minor.heldUpgrades = [{ version: '1.2.1', takeEarly: '' }] as never
      const holes = { axios: [hole('A', 'high', { 1: '1.0.0', 2: '1.2.0' })] }
      expect((await summarize([minor], holes)).get(minor)).toHaveProperty(
        'heldFix.version',
        '1.2.1'
      )
      const written = { ...minor, applied: '^1.0.1' }
      expect((await summarize([written], holes)).get(written)).not.toHaveProperty('heldFix')
    })
  })

  it('names a fix that ignoreMajor and the cooldown both hold back', async () => {
    const capped: PackageInfo = {
      ...{ ...axios, currentVersion: '^1.0.0', rangeVersion: '^1.0.0', latestVersion: '1.0.0' },
      ...{ isOutdated: false, hasRangeUpdate: false, hasMajorUpdate: false },
      heldMajors: [{ version: '2.0.0' }] as never,
    }
    const fixed = await summarize([capped], { axios: [hole('A', 'high', { 1: '<2.0.0' })] })
    expect(fixed.get(capped)).toMatchObject({ ignoredFix: { version: '2.0.0', clears: 1 } })
    expect(fixed.get(capped)).not.toHaveProperty('heldFix')
  })

  it('counts what the written version has too, when nothing says what is installed', async () => {
    const written = { ...axios, currentVersion: '^1.0.0', applied: '^1.1.0' }
    const holes = { axios: [hole('A', 'low', { 1: '1.0.0' }), hole('B', 'high', { 2: '1.1.0' })] }
    expect((await summarize([written], holes)).get(written)).toMatchObject({
      count: 2,
      highestSeverity: 'high',
    })
  })

  it('has every declaration, each with what its own version has', async () => {
    const second = { ...axios, packageJsonPath: '/repo/b/package.json' }
    const upgraded = { ...axios, currentVersion: '^1.16.0' }
    const quiet = { ...axios, name: 'left-pad' }
    const result = await summarize([axios, second, upgraded, quiet], {
      axios: [hole('A', 'high', { 1: '<1.0.0' })],
    })
    expect([...result.keys()]).toEqual([axios, second])
  })

  it('counts what the installed version has as well, once', async () => {
    const holes = {
      axios: [
        hole('A', 'low', { 1: '<0.27.1', 2: '>=0.27.1 <0.27.2' }),
        hole('B', 'high', { 3: '0.27.1' }),
      ],
    }
    const result = await summarize([axios], holes, new Map([[axios, '0.27.1']]))
    expect(result.get(axios)).toMatchObject({
      count: 2,
      highestSeverity: 'high',
      fixedByRange: true,
      fixedByLatest: true,
      advisories: [
        { title: 'B' },
        { title: 'A', vulnerableVersions: '<0.27.1 || >=0.27.1 <0.27.2' },
      ],
    })
  })

  it('calls going back to an older version than the installed one no fix', async () => {
    const holes = { axios: [hole('A', 'high', { 1: '0.27.3' })] }
    const result = await summarize([axios], holes, new Map([[axios, '0.27.3']]))
    expect(result.get(axios)).toMatchObject({
      fixedByRange: false,
      fixedByLatest: true,
      advisories: [{ fixedByRange: false, fixedByLatest: true }],
    })
  })

  it('says that a fix is unknown when the registry did not answer about the targets', async () => {
    const result = await summarize(
      [axios],
      { axios: [hole('A', 'high', { 1: '<0.27.1' })] },
      undefined,
      {
        status: (request) => (request === 0 ? 200 : 500),
      }
    )
    expect(result.get(axios)).toMatchObject({
      count: 1,
      fixUnknown: true,
      fixedByRange: false,
      fixedByLatest: false,
      advisories: [{ fixedByRange: false, fixedByLatest: false }],
    })
  })

  describe('with newer versions that are not on offer', () => {
    const stuck = (...newer: string[]): PackageInfo => ({
      ...axios,
      name: 'stuck',
      currentVersion: '^1.0.0',
      rangeVersion: '^1.0.0',
      latestVersion: '1.0.0',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      newerVersions: () => newer.map((version) => ({ version, reason: 'notNewest' })),
    })

    it('asks about all of them once more when the newest is no fix, and names the one that is', async () => {
      const pkg = stuck('1.1.0', '1.1.1', '2.0.0', '3.0.0')
      const ranges = { 1: '<1.1.1', 2: '>=2.0.0' }
      const result = await summarize([pkg], { stuck: [hole('A', 'high', ranges)] })
      // Not about 1.1.0, which is known to have the hole.
      expect(asked.map((body) => new Set(body.stuck))).toEqual([
        new Set(['1.0.0']),
        new Set(['3.0.0', '1.0.0']),
        new Set(['1.1.1', '1.0.0']),
      ])
      expect(result.get(pkg)).toMatchObject({ notOfferedFix: { version: '1.1.1', clears: 1 } })
      expect(result.get(pkg)).not.toHaveProperty('fixUnknown')
    })

    it('does not ask when one on offer is a fix, all have the hole, or an older one is no way', async () => {
      const fixed = { ...stuck('1.1.0', '1.2.0'), latestVersion: '1.2.0', hasMajorUpdate: true }
      await summarize([fixed], { stuck: [hole('A', 'high', { 1: '<1.1.0' })] })
      expect(asked).toHaveLength(2)

      const hopeless = stuck('1.1.0', '1.2.0')
      const none = await summarize([hopeless], { stuck: [hole('A', 'high', { 1: '>=1.0.0' })] })
      expect(asked).toHaveLength(2)
      expect(none.get(hopeless)).not.toHaveProperty('fixUnknown')

      const age = { publishedAt: '', ageMinutes: 60, eligibleInMinutes: 60 }
      const waiting = { version: '1.2.0', ...age, takeEarly: 'exempt it' }
      const held = { ...stuck('1.1.0', '1.2.0', '1.3.0'), heldUpgrades: [waiting] }
      const { heldFix } =
        (await summarize([held], { stuck: [hole('A', 'high', { 1: '<1.1.0', 2: '1.3.0' })] })).get(
          held
        ) ?? {}
      expect(heldFix?.version).toBe('1.2.0')
      expect(asked).toHaveLength(2)

      const ahead = stuck('1.1.0', '1.2.0')
      const holes = { stuck: [hole('A', 'high', { 1: '1.0.0 || 1.2.0' })] }
      await summarize([ahead], holes, new Map([[ahead, '1.2.0']]))
      expect(asked).toHaveLength(2)
    })

    it('asks when all there is on offer is older than the one in use', async () => {
      const pkg = { ...stuck('1.1.0', '1.2.0'), latestVersion: '0.9.0' }
      const holes = { stuck: [hole('A', 'high', { 1: '1.0.0', 2: '1.2.0' })] }
      const result = await summarize([pkg], holes)
      expect(result.get(pkg)).toMatchObject({ notOfferedFix: { version: '1.1.0' } })
    })

    it('does not ask about what lies before the version that was written', async () => {
      const pkg = { ...stuck('1.1.0', '1.2.0', '1.3.0'), applied: '^1.2.0' }
      await summarize([pkg], { stuck: [hole('A', 'high', { 1: '1.0.0', 2: '>=1.2.0' })] })
      expect(asked).toHaveLength(2)
    })

    it('has nothing left to ask about once a fix is written', async () => {
      const pkg = { ...stuck('1.1.0', '1.2.0', '1.3.0'), applied: '^1.2.0' }
      const result = await summarize([pkg], { stuck: [hole('A', 'high', { 1: '<1.2.0' })] })
      expect(asked).toHaveLength(2)
      expect(result.get(pkg)).not.toHaveProperty('fixUnknown')
    })

    it('says that a fix is unknown when either question got no answer', async () => {
      const holes = { stuck: [hole('A', 'high', { 1: '<1.1.0', 2: '>=1.2.0' })] }
      for (const failing of [1, 2]) {
        const pkg = stuck('1.1.0', '1.2.0')
        const status = (request: number) => (request === failing ? 404 : 200)
        const result = await summarize([pkg], holes, undefined, { status })
        // A registry that has just failed is not asked again.
        expect(asked).toHaveLength(failing + 1)
        expect(result.get(pkg)).toMatchObject({ fixUnknown: true })
        expect(result.get(pkg)).not.toHaveProperty('notOfferedFix')
      }
    })
  })

  it('claims no fix when the newest version old enough is older than the declared one', async () => {
    const fresh = {
      ...axios,
      currentVersion: '~2.0.0',
      rangeVersion: '~2.0.0',
      latestVersion: '1.0.2',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
    }
    const result = await summarize([fresh], {
      axios: [hole('A', 'high', { 1: '>=2.0.0 <3.0.1' })],
    })
    expect(result.get(fresh)).toMatchObject({
      fixedByRange: false,
      fixedByLatest: false,
      advisories: [{ fixedByRange: false, fixedByLatest: false }],
    })
  })

  it("leaves out the repo's own packages, whose names may be somebody else's on npm", async () => {
    const own = { ...axios, unpublished: true as const }
    const result = await summarize([own], { axios: [hole('A', 'high', { 1: '<1.0.0' })] })
    expect(result.size).toBe(0)
  })
})
