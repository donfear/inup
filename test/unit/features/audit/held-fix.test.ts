import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkable,
  cooldownNotice,
  describeCooldownNotices,
  describeFix,
  fetchVulnerabilitiesPerVersion,
  findHeldFixes,
  fixOutOfReach,
  KnownAdvisories,
} from '../../../../src/features/audit'
import type { NotOffered, NotOfferedFix } from '../../../../src/shared/types'
import { advisoryEndpoint } from '../../../helpers/advisory-endpoint'

const held = (version: string) => ({
  version,
  publishedAt: '2026-12-28T00:00:00.000Z',
  ageMinutes: 60,
  eligibleInMinutes: 10_020,
  takeEarly: `add "vuln@${version}" to minimumReleaseAgeExclude in pnpm-workspace.yaml`,
})
/** Nothing on offer: every newer version is held. */
const onHold = (...versions: string[]) => ({
  name: 'vuln',
  currentVersion: '^1.0.0',
  rangeVersion: '^1.0.0',
  latestVersion: '1.0.0',
  hasRangeUpdate: false,
  hasMajorUpdate: false,
  heldUpgrades: versions.map(held),
})

type Subject = Parameters<typeof findHeldFixes>[0]

/** The held fixes of a package declared as ^1.0.0, after the registry was asked about every version. */
async function heldFixes(pkg: Subject, affected: string[], installed?: string) {
  const ranges = affected.map((range, i) => ({
    ghsa: `G${i}`,
    severity: 'high',
    ranges: { [i]: range },
  }))
  vi.stubGlobal('fetch', advisoryEndpoint({ vuln: ranges }).fetch)
  const declared = [{ name: 'vuln', version: '^1.0.0' }]
  const known = new KnownAdvisories(declared, await fetchVulnerabilitiesPerVersion(declared))
  const kept = [...(pkg.heldUpgrades ?? []), ...(pkg.heldMajors ?? [])].map((one) => one.version)
  const now = [pkg.applied, installed].filter((version) => version !== undefined)
  const beyond = (pkg.newerVersions?.() ?? []).map((one) => one.version)
  const versions = [pkg.rangeVersion, pkg.latestVersion, ...now, ...kept, ...beyond]
  await known.ask([{ name: 'vuln', versions }])
  const counted = ['^1.0.0', ...now].flatMap((version) => known.of('vuln', version) ?? [])
  return findHeldFixes(pkg, [...new Set(counted)], known, installed)
}
const heldFix = async (pkg: Subject, ...affected: string[]) =>
  (await heldFixes(pkg, affected)).heldFix

describe('findHeldFixes', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is the lowest held version that clears the advisories', async () => {
    expect(await heldFix(onHold('1.0.1', '1.0.2', '2.0.0'), '<1.0.2')).toEqual({
      ...held('1.0.2'),
      clears: 1,
    })
  })

  it('is undefined when nothing is held, or no held version clears anything', async () => {
    expect(await heldFix({ ...onHold(), heldUpgrades: undefined }, '<1.0.1')).toBeUndefined()
    expect(await heldFix(onHold('1.0.1'), '<=1.9.9')).toBeUndefined()
  })

  it('counts a fix for one advisory of two, and prefers a version that clears both', async () => {
    // The critical one must not go unmentioned because of one that has no fix at all.
    expect(await heldFix(onHold('1.0.1'), '<1.0.1', '<=1.9.9')).toMatchObject({
      version: '1.0.1',
      clears: 1,
    })
    expect(await heldFix(onHold('1.0.1', '1.0.2'), '<1.0.1', '<1.0.2')).toMatchObject({
      version: '1.0.2',
      clears: 2,
    })
  })

  it('stays out of it when an upgrade on offer already fixes the same', async () => {
    const inRange = { ...onHold('1.0.2'), rangeVersion: '1.0.1', hasRangeUpdate: true }
    expect(await heldFix(inRange, '<1.0.1')).toBeUndefined()
    const older = { ...onHold('3.0.0'), latestVersion: '2.0.0', hasMajorUpdate: true }
    expect(await heldFix(older, '<2.0.0')).toBeUndefined()
  })

  it('names the held fix in the range when only a newer major on offer has it', async () => {
    const backport = { ...onHold('1.0.1'), latestVersion: '2.0.0', hasMajorUpdate: true }
    expect(await heldFix(backport, '<1.0.1')).toMatchObject({ version: '1.0.1' })
  })

  it('is no version that trades one vulnerability for another', async () => {
    expect(await heldFix(onHold('1.0.1'), '<1.0.1', '>=1.0.1 <1.0.2')).toBeUndefined()
    expect(await heldFix(onHold('1.0.1', '1.0.2'), '<1.0.1', '>=1.0.1 <1.0.2')).toMatchObject({
      version: '1.0.2',
      clears: 1,
    })
  })

  it('is no version that the registry was not asked about', () => {
    const advisory = { id: 1, title: 'A', severity: 'high' as const, url: 'u' }
    const open = [{ ...advisory, vulnerable_versions: '<1.0.1' }]
    expect(findHeldFixes(onHold('1.0.1'), open, new KnownAdvisories())).toEqual({})
  })

  it('says how many the version has itself that the package has not', async () => {
    const affected = ['<1.0.1', '<1.0.1', '=1.0.1']
    expect(await heldFix(onHold('1.0.1'), ...affected)).toMatchObject({ clears: 2, adds: 1 })
    // One that the package has too is not its own.
    const kept = await heldFix(onHold('1.0.1'), '<1.0.1', '<=1.0.1')
    expect(kept).toMatchObject({ clears: 1 })
    expect(kept).not.toHaveProperty('adds')
  })

  it('is not kept from being named by an upgrade with a vulnerability of its own', async () => {
    const inRange = { ...onHold('1.0.2'), rangeVersion: '1.0.1', hasRangeUpdate: true }
    expect(await heldFix(inRange, '<1.0.1', '=1.0.1')).toMatchObject({
      version: '1.0.2',
      clears: 1,
    })
    // As long as it is one that the held version doesn't have.
    expect(await heldFix(inRange, '<1.0.1', '>=1.0.1')).toBeUndefined()
  })

  it('compares with what was written, and still counts what was there before it', async () => {
    const applied = { ...onHold('1.0.2'), applied: '^1.0.1' }
    const affected = ['<1.0.1', '<1.0.2']
    expect(await heldFix(applied, ...affected)).toMatchObject({ version: '1.0.2', clears: 2 })
    // One for one is no better, although it has fewer than the package had.
    expect(await heldFix(applied, ...affected, '=1.0.2')).toBeUndefined()
    expect(await heldFix(onHold('1.0.2'), ...affected, '=1.0.2')).toMatchObject({ clears: 2 })
  })

  it('compares with what is installed, and goes back to nothing older', async () => {
    const found = await heldFixes(onHold('1.0.1', '1.0.3'), ['=1.0.0', '=1.0.2'], '1.0.2')
    expect(found.heldFix).toMatchObject({ version: '1.0.3', clears: 2 })
    expect((await heldFixes(onHold('1.0.1'), ['=1.0.2'], '1.0.2')).heldFix).toBeUndefined()
  })

  describe('with versions that ignoreMajor rules out as well', () => {
    const major = held('2.0.0')
    const ignoring = (pkg: Subject) => ({ ...pkg, majorIgnored: true, heldMajors: [major] })

    it('names the one that fixes it apart from the held fix', async () => {
      expect(await heldFixes(ignoring(onHold()), ['<2.0.0'])).toEqual({
        ignoredFix: { ...major, clears: 1 },
      })
      expect(await heldFixes(ignoring(onHold()), ['<=2.0.0'])).toEqual({})
    })

    it('names it next to a held fix only when it fixes more', async () => {
      const both = await heldFixes(ignoring(onHold('1.0.1')), ['<1.0.1', '<2.0.0'])
      expect(both).toMatchObject({
        heldFix: { version: '1.0.1', clears: 1 },
        ignoredFix: { version: '2.0.0', clears: 2 },
      })
      expect(await heldFixes(ignoring(onHold('1.0.1')), ['<1.0.1'])).toEqual({
        heldFix: { ...held('1.0.1'), clears: 1 },
      })
    })

    it('leaves it out when an older version does the same, even one that only ignoreMajor keeps out', async () => {
      const pkg = { ...ignoring(onHold()), latestVersion: '2.0.0', heldMajors: [held('3.0.0')] }
      expect(await heldFixes(pkg, ['<2.0.0'])).toEqual({})
      expect(await heldFixes(pkg, ['<3.0.0'])).toMatchObject({ ignoredFix: { version: '3.0.0' } })
    })
  })
})

describe('findHeldFixes, with versions that are not offered', () => {
  afterEach(() => vi.unstubAllGlobals())
  const above = (version: string) => ({
    version,
    reason: 'aboveLatestTag' as const,
    latestTag: '1.0.0',
  })
  const beyond = (pkg: Subject, ...others: NotOffered[]) => ({
    ...pkg,
    newerVersions: () => [...others, above('3.0.0')],
  })

  it('names the one that fixes what nothing else does', async () => {
    expect(await heldFixes(beyond(onHold()), ['<3.0.0'])).toEqual({
      notOfferedFix: { ...above('3.0.0'), clears: 1 },
    })
    expect(await heldFixes(beyond(onHold()), ['>=0'])).toEqual({})
    // It has another one itself.
    expect(await heldFixes(beyond(onHold()), ['<3.0.0', '<3.0.0', '3.0.0'])).toEqual({
      notOfferedFix: { ...above('3.0.0'), clears: 2, adds: 1 },
    })
  })

  it('leaves it out when one that is on offer, or only waits, does the same', async () => {
    const offered = { ...onHold(), latestVersion: '2.0.0', hasMajorUpdate: true }
    expect(await heldFixes(beyond(offered), ['<2.0.0'])).toEqual({})
    expect(await heldFixes(beyond(onHold('1.0.1')), ['<1.0.1'])).toEqual({
      heldFix: { ...held('1.0.1'), clears: 1 },
    })
    const ignored = { ...onHold(), heldMajors: [held('2.0.0')] }
    expect(await heldFixes(beyond(ignored), ['<2.0.0'])).toEqual({
      ignoredFix: { ...held('2.0.0'), clears: 1 },
    })
    expect(await heldFixes(beyond(ignored), ['<2.0.0', '<3.0.0'])).toMatchObject({
      ignoredFix: { version: '2.0.0', clears: 1 },
      notOfferedFix: { version: '3.0.0', clears: 2 },
    })
  })

  it('is the lowest, in the declared range before outside it, and not deprecated', async () => {
    const passed = (version: string, deprecated?: string): NotOffered => ({
      version,
      reason: 'notNewest',
      ...(deprecated ? { deprecated } : {}),
    })
    const all = [passed('1.1.0'), passed('1.2.0'), passed('2.0.0')]
    const fixOf = async (pkg: Subject, ...affected: string[]) =>
      (await heldFixes(pkg, affected)).notOfferedFix
    expect(await fixOf(beyond(onHold(), ...all), '<1.0.1')).toEqual({
      ...passed('1.1.0'),
      clears: 1,
    })
    expect(await fixOf(beyond(onHold(), ...all), '<1.2.0')).toMatchObject({ version: '1.2.0' })
    expect(await fixOf(beyond(onHold(), ...all), '<=1.2.0')).toMatchObject({ version: '2.0.0' })
    // One that fixes more is better than one that is nearer.
    const both = await fixOf(beyond(onHold(), ...all), '<1.1.0', '<2.0.0')
    expect(both).toMatchObject({ version: '2.0.0', clears: 2 })
    // The deprecated one only when no other in the range has the fix.
    const old = passed('1.1.0', 'broken')
    const others = [passed('1.2.0'), passed('2.0.0')]
    expect(await fixOf(beyond(onHold(), old, ...others), '<1.1.0')).toEqual({
      ...passed('1.2.0'),
      clears: 1,
    })
    expect(await fixOf(beyond(onHold(), old, passed('2.0.0')), '<1.1.0')).toEqual({
      ...old,
      clears: 1,
    })
    // The range is that of the version that was just written.
    const written = { ...beyond(onHold(), passed('2.1.0', 'broken')), applied: '^2.0.0' }
    expect(await fixOf(written, '<2.1.0')).toMatchObject({ version: '2.1.0' })
  })

  it('is none when a newer one on offer does the same, nor one that only waits', async () => {
    const passed: NotOffered = { version: '1.1.0', reason: 'notNewest' }
    const offered = { ...onHold(), latestVersion: '2.0.0', hasMajorUpdate: true }
    expect(await heldFixes(beyond(offered, passed), ['<1.1.0'])).toEqual({})
    // Both wait, and each has the hole that the other one fixes.
    const waiting = onHold('1.1.0', '1.2.0')
    const pkg = { ...waiting, newerVersions: () => [passed, { ...passed, version: '1.2.0' }] }
    expect(await heldFixes(pkg, ['1.0.0 || 1.1.0', '1.0.0 || 1.2.0'])).toEqual({
      heldFix: { ...held('1.1.0'), clears: 1 },
    })
  })

  it('counts what the installed version has', async () => {
    const pkg = beyond(onHold(), { version: '1.2.0', reason: 'notNewest' })
    expect(await heldFixes(pkg, ['1.1.0'], '1.1.0')).toMatchObject({
      notOfferedFix: { version: '1.2.0', clears: 1 },
    })
  })

  it('counts out the prereleases, about which npm says nothing', () => {
    const rc = { version: '2.0.0-rc.1', reason: 'prerelease' as const }
    expect(checkable([rc, above('3.0.0')])).toEqual([above('3.0.0')])
    expect(checkable()).toEqual([])
  })
})

describe('describeFix', () => {
  it('is a fix only without any vulnerability left', () => {
    expect(describeFix({ clears: 2 }, 2)).toBe('fixes it')
    expect(describeFix({ clears: 1 }, 2)).toBe('fixes 1')
    expect(describeFix({ clears: 2, adds: 1 }, 2)).toBe('fixes 2, has 1 of its own')
  })
})

describe('fixOutOfReach', () => {
  const found = { count: 2, highestSeverity: 'high' as const }
  const ignoredFix = { ...held('3.0.0'), clears: 2 }

  it('names what keeps the version out', () => {
    const ignored = { latestVersion: '2.0.0', majorIgnored: true }
    const byConfig = 'fixed by 2.0.0, which ignoreMajor holds back'
    expect(fixOutOfReach(ignored, { ...found, fixedByLatest: true })).toBe(byConfig)
    expect(fixOutOfReach(ignored, { ...found, fixedByLatest: true, ignoredFix })).toBe(byConfig)
    expect(fixOutOfReach({ latestVersion: '2.0.0' }, { ...found, ignoredFix })).toBe(
      'fixed by 3.0.0, which ignoreMajor and the cooldown hold back'
    )
  })

  it('says how far one goes that has a vulnerability itself', () => {
    const some = { ...ignoredFix, adds: 1 }
    expect(fixOutOfReach({ latestVersion: '2.0.0' }, { ...found, ignoredFix: some })).toBe(
      '3.0.0, which ignoreMajor and the cooldown hold back, fixes 2, has 1 of its own'
    )
  })

  it('names one that is not offered, and why', () => {
    const fix = (more: object) => {
      const notOfferedFix = { version: '3.0.0', clears: 2, ...more } as NotOfferedFix
      return fixOutOfReach({ latestVersion: '2.0.0' }, { ...found, notOfferedFix })
    }
    expect(fix({ reason: 'aboveLatestTag', latestTag: '2.0.0' })).toBe(
      "fixed by 3.0.0, which is above the registry's latest tag (2.0.0)"
    )
    expect(fix({ reason: 'deprecated', adds: 1 })).toBe(
      '3.0.0, which is deprecated, fixes 2, has 1 of its own'
    )
  })

  it('is nothing when the config keeps no fix out', () => {
    expect(fixOutOfReach({ latestVersion: '2.0.0', majorIgnored: true }, found)).toBeUndefined()
    const onOffer = { ...found, fixedByLatest: true }
    expect(fixOutOfReach({ latestVersion: '2.0.0' }, onOffer)).toBeUndefined()
  })
})

const cooldown = { minimumReleaseAge: 10_080, source: 'pnpm-workspace.yaml' }

describe('describeCooldownNotices', () => {
  const vulnerable = {
    name: 'vuln',
    current: '^1.0.0',
    count: 1,
    highestSeverity: 'critical' as const,
    heldFix: { ...held('1.0.1'), clears: 1 },
  }

  it('says what is open, which version fixes it, what holds it and how to take it early', () => {
    expect(describeCooldownNotices([vulnerable], cooldown)).toEqual([
      '1 package(s) have a known vulnerability whose fix the release-age cooldown (7d, from pnpm-workspace.yaml) holds back:',
      '  vuln  ^1.0.0 → 1.0.1  [vuln: 1 critical]  published 1h ago, 6d left',
      '    To take it now, add "vuln@1.0.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml.',
    ])
  })

  it('has one entry per package and range, however many files declare it', () => {
    const lines = describeCooldownNotices(
      [vulnerable, { ...vulnerable }, { ...vulnerable, current: '~1.0.0' }],
      cooldown
    )
    expect(lines).toHaveLength(5)
    expect(lines[0]).toMatch(/^1 package\(s\)/)
  })

  it('says when the held version fixes only some, and when it is due', () => {
    const heldFix = { ...held('1.0.1'), eligibleInMinutes: 0, clears: 1 }
    expect(describeCooldownNotices([{ ...vulnerable, count: 3, heldFix }], cooldown)[1]).toBe(
      '  vuln  ^1.0.0 → 1.0.1  [vuln: 3 critical, fixes 1]  published 1h ago'
    )
  })

  it('says what no version fixes below the held fixes', () => {
    const { heldFix: _, ...rest } = vulnerable
    const fresh = { ...rest, name: 'fresh', installed: held('1.0.0') }

    const alone = describeCooldownNotices([fresh, { ...fresh }], cooldown)
    expect(alone).toEqual([
      '1 package(s) have a known vulnerability that no upgrade on offer fixes, in a version that is itself inside the release-age cooldown (7d, from pnpm-workspace.yaml):',
      '  fresh  ^1.0.0  [vuln: 1 critical]  published 1h ago',
      'Consider an older version until there is a fix.',
    ])
    const both = describeCooldownNotices([fresh, vulnerable], cooldown)
    expect(both).toEqual([...describeCooldownNotices([vulnerable], cooldown), '', ...alone])
  })

  it('is empty when there is nothing to say', () => {
    expect(describeCooldownNotices([], cooldown)).toEqual([])
  })
})

describe('cooldownNotice', () => {
  const found = { count: 1, highestSeverity: 'high' as const }
  const pkg = { name: 'vuln', currentVersion: '^1.0.0', latestVersion: '1.0.0' }
  const notice = { name: 'vuln', current: '^1.0.0', ...found }
  const installedInCooldown = held('1.0.0')

  it('is about the held fix first, then about a fresh installed version', () => {
    const heldFix = { ...held('1.0.1'), clears: 1 }
    expect(cooldownNotice({ ...pkg, installedInCooldown }, { ...found, heldFix })).toEqual([
      { ...notice, heldFix, heldVersions: 1 },
    ])
    expect(cooldownNotice({ ...pkg, installedInCooldown }, found)).toEqual([
      { ...notice, installed: installedInCooldown },
    ])
  })

  it('says what is known of the versions that are kept out', () => {
    const heldByCooldown = { ...held('1.0.2'), count: 3 }
    const lines = (more: object, vulnerability: object = found) =>
      describeCooldownNotices(
        cooldownNotice({ ...pkg, ...more }, { ...found, ...vulnerability }),
        cooldown
      )
    const heldFix = { ...held('1.0.1'), clears: 1 }
    expect(lines({ heldByCooldown }, { heldFix })[1]).toBe(
      '  vuln  ^1.0.0 → 1.0.1  [vuln: 1 high]  published 1h ago, 6d left (+2 more held)'
    )
    const fresh = { heldByCooldown, installedInCooldown }
    expect(lines(fresh)[1]).toBe(
      '  vuln  ^1.0.0  [vuln: 1 high → not fixed by 1.0.2, which is held back]  published 1h ago'
    )
    for (const unknown of [{ fixUnknown: true }, { heldFixUnknown: 'failed' }]) {
      expect(lines(fresh, unknown)[1]).toContain(
        '[vuln: 1 high → not checked whether 1.0.2, which is held back, fixes it]'
      )
    }
    const capped = { ...fresh, latestVersion: '2.0.0', majorIgnored: true }
    expect(lines(capped, { fixedByLatest: true })[1]).toContain(
      '[vuln: 1 high → fixed by 2.0.0, which ignoreMajor holds back]'
    )
    expect(lines(capped)[1]).toContain('not fixed by 1.0.2')
    const ignoredFix = { ...held('3.0.0'), clears: 1 }
    expect(lines({ installedInCooldown }, { ignoredFix })[1]).toContain(
      '[vuln: 1 high → fixed by 3.0.0, which ignoreMajor and the cooldown hold back]'
    )
  })

  it('names the version that would do more than the held fix', () => {
    const vulnerability = {
      ...{ ...found, count: 2 },
      heldFix: { ...held('1.0.1'), clears: 1 },
      ignoredFix: { ...held('3.0.0'), clears: 2 },
    }
    expect(describeCooldownNotices(cooldownNotice(pkg, vulnerability), cooldown)[1]).toBe(
      '  vuln  ^1.0.0 → 1.0.1  [vuln: 2 high, fixes 1; fixed by 3.0.0, which ignoreMajor and the cooldown hold back]  published 1h ago, 6d left'
    )
  })

  it('names one that is not offered next to the held fix', () => {
    const notOfferedFix = { version: '3.0.0', reason: 'deprecated' as const, clears: 2 }
    const vulnerability = { ...found, count: 2, heldFix: { ...held('1.0.1'), clears: 1 } }
    const lines = describeCooldownNotices(
      cooldownNotice(pkg, { ...vulnerability, notOfferedFix }),
      cooldown
    )
    expect(lines[1]).toContain('[vuln: 2 high, fixes 1; fixed by 3.0.0, which is deprecated]')
  })

  it('leaves out a vulnerability that nothing can be done about', () => {
    expect(cooldownNotice(pkg, found)).toEqual([])
  })
})
