import { describe, expect, it } from 'vitest'
import {
  cooldownNotice,
  describeCooldownNotices,
  findHeldFix,
} from '../../../../src/features/audit'

const held = (version: string) => ({
  version,
  publishedAt: '2026-12-28T00:00:00.000Z',
  ageMinutes: 60,
  eligibleInMinutes: 10_020,
  takeEarly: `add "vuln@${version}" to minimumReleaseAgeExclude in pnpm-workspace.yaml`,
})
/** Nothing on offer: every newer version is held. */
const onHold = (...versions: string[]) => ({
  currentVersion: '^1.0.0',
  rangeVersion: '^1.0.0',
  latestVersion: '1.0.0',
  hasRangeUpdate: false,
  hasMajorUpdate: false,
  heldUpgrades: versions.map(held),
})

describe('findHeldFix', () => {
  it('is the lowest held version that clears the advisories', () => {
    expect(findHeldFix(onHold('1.0.1', '1.0.2', '2.0.0'), ['<1.0.2'])).toEqual({
      ...held('1.0.2'),
      clears: 1,
    })
  })

  it('is undefined when nothing is held, or no held version clears anything', () => {
    expect(findHeldFix({ ...onHold(), heldUpgrades: undefined }, ['<1.0.1'])).toBeUndefined()
    expect(findHeldFix(onHold('1.0.1'), ['<=1.9.9'])).toBeUndefined()
    // A range nobody can read never counts as fixed.
    expect(findHeldFix(onHold('1.0.1'), ['not a range'])).toBeUndefined()
  })

  it('counts a fix for one advisory of two, and prefers a version that clears both', () => {
    // The critical one must not go unmentioned because of one that has no fix at all.
    expect(findHeldFix(onHold('1.0.1'), ['<1.0.1', '<=1.9.9'])).toMatchObject({
      version: '1.0.1',
      clears: 1,
    })
    expect(findHeldFix(onHold('1.0.1', '1.0.2'), ['<1.0.1', '<1.0.2'])).toMatchObject({
      version: '1.0.2',
      clears: 2,
    })
  })

  it('stays out of it when an upgrade on offer already fixes the same', () => {
    const inRange = { ...onHold('1.0.2'), rangeVersion: '1.0.1', hasRangeUpdate: true }
    expect(findHeldFix(inRange, ['<1.0.1'])).toBeUndefined()
    const older = { ...onHold('3.0.0'), latestVersion: '2.0.0', hasMajorUpdate: true }
    expect(findHeldFix(older, ['<2.0.0'])).toBeUndefined()
  })

  it('names the held fix in the range when only a newer major on offer has it', () => {
    const backport = { ...onHold('1.0.1'), latestVersion: '2.0.0', hasMajorUpdate: true }
    expect(findHeldFix(backport, ['<1.0.1'])).toMatchObject({ version: '1.0.1' })
  })
})

describe('describeCooldownNotices', () => {
  const cooldown = { minimumReleaseAge: 10_080, source: 'pnpm-workspace.yaml' }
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
  const pkg = { name: 'vuln', currentVersion: '^1.0.0' }
  const notice = { name: 'vuln', current: '^1.0.0', ...found }
  const installedInCooldown = held('1.0.0')

  it('is about the held fix first, then about a fresh installed version', () => {
    const heldFix = { ...held('1.0.1'), clears: 1 }
    expect(cooldownNotice({ ...pkg, installedInCooldown }, { ...found, heldFix })).toEqual([
      { ...notice, heldFix },
    ])
    expect(cooldownNotice({ ...pkg, installedInCooldown }, found)).toEqual([
      { ...notice, installed: installedInCooldown },
    ])
  })

  it('leaves out a vulnerability that nothing can be done about', () => {
    expect(cooldownNotice(pkg, found)).toEqual([])
  })
})
