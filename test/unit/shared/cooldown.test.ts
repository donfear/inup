import semver from 'semver'
import { describe, expect, it } from 'vitest'
import {
  applyReleaseAgeCooldown,
  buildCooldownHold,
  countHeldPackages,
  packagesWithHolds,
  releaseAgeExemption,
  takeEarlyHint,
  versionsInCooldown,
} from '../../../src/shared/cooldown'
import type { OfferedVersions, ParsedVersions } from '../../../src/shared/versions'

const NOW = Date.parse('2026-09-18T12:00:00.000Z')
const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString()

/** One hour, so "5 minutes old" is fresh and "10 000 minutes old" is not. */
const WINDOW = 60

const parsed = (over: Partial<ParsedVersions> = {}): ParsedVersions => ({
  latestVersion: '1.2.0',
  allVersions: ['1.2.0', '1.1.0', '1.0.0'],
  prereleaseVersions: [],
  publishTimes: {
    '1.2.0': minutesAgo(5),
    '1.1.0': minutesAgo(10_000),
    '1.0.0': minutesAgo(20_000),
  },
  ...over,
})

const run = (
  data: OfferedVersions,
  over: Partial<Parameters<typeof applyReleaseAgeCooldown>[1]> = {}
) =>
  applyReleaseAgeCooldown(data, {
    minimumReleaseAgeMinutes: WINDOW,
    installed: semver.parse('1.0.0'),
    specifier: '^1.0.0',
    now: NOW,
    ...over,
  })

describe('applyReleaseAgeCooldown', () => {
  it('is a pass-through when the window is zero or negative', () => {
    const data = parsed()

    for (const minimumReleaseAgeMinutes of [0, -1]) {
      const decision = run(data, { minimumReleaseAgeMinutes })
      // Same object, not a copy: a disabled policy must not even reshape the packument.
      expect(decision.data).toBe(data)
      expect(decision.held).toBeUndefined()
      expect(decision.withheldTotal).toBe(0)
    }
  })

  it('is a pass-through when the registry exposes no publish times', () => {
    // Fail open. Acting on absent evidence would hide every version of every package.
    const data = parsed({ publishTimes: undefined })

    const decision = run(data)

    expect(decision.data).toBe(data)
    expect(decision.withheldTotal).toBe(0)
  })

  it('is a pass-through when every version is already old enough', () => {
    const data = parsed({
      publishTimes: {
        '1.2.0': minutesAgo(10_000),
        '1.1.0': minutesAgo(20_000),
        '1.0.0': minutesAgo(30_000),
      },
    })

    const decision = run(data)

    expect(decision.data).toBe(data)
    expect(decision.held).toBeUndefined()
  })

  it('withholds the fresh release and falls back to the newest eligible version', () => {
    const decision = run(parsed())

    expect(decision.data.latestVersion).toBe('1.1.0')
    expect(decision.data.allVersions).toEqual(['1.1.0', '1.0.0'])
    expect(decision.held).toEqual({
      version: '1.2.0',
      publishedAt: minutesAgo(5),
      ageMinutes: 5,
      // 60-minute window, published 5 minutes ago.
      eligibleInMinutes: 55,
      count: 1,
    })
    expect(decision.withheldTotal).toBe(1)
  })

  it('treats a version published exactly at the cutoff as eligible', () => {
    const data = parsed({ publishTimes: { '1.2.0': minutesAgo(WINDOW) } })

    const decision = run(data)

    expect(decision.data).toBe(data)
  })

  it('keeps the latest, and what is said about it, when only a version below it was withheld', () => {
    const data = parsed({
      latestVersion: '2.0.0',
      allVersions: ['2.0.0', '1.0.5', '1.0.0'],
      publishTimes: {
        '2.0.0': minutesAgo(10_000),
        '1.0.5': minutesAgo(5), // a fresh backport, not the latest
        '1.0.0': minutesAgo(20_000),
      },
      deprecations: [{ text: 'use something else', versions: ['2.0.0'] }],
    })

    const decision = run(data)

    expect(decision.data.latestVersion).toBe('2.0.0')
    expect(decision.data.allVersions).toEqual(['2.0.0', '1.0.0'])
    expect(decision.data.deprecations).toBe(data.deprecations)
  })

  it('falls back to the installed version when every release is too young', () => {
    const data = parsed({
      latestVersion: '1.2.0',
      allVersions: ['1.2.0'],
      publishTimes: { '1.2.0': minutesAgo(5) },
    })

    const decision = run(data, { installed: semver.parse('1.0.0') })

    // Nothing to upgrade to (yet) — never a pretend-latest the resolver could pick.
    expect(decision.data.latestVersion).toBe('1.0.0')
    expect(decision.data.allVersions).toEqual([])
  })

  it('falls back to the raw specifier when the installed version is unparsable', () => {
    const data = parsed({
      latestVersion: '1.2.0',
      allVersions: ['1.2.0'],
      publishTimes: { '1.2.0': minutesAgo(5) },
    })

    const decision = run(data, { installed: null, specifier: 'latest' })

    expect(decision.data.latestVersion).toBe('latest')
  })

  describe('prerelease channel', () => {
    const withPrereleases = (): ParsedVersions =>
      parsed({
        latestVersion: '1.1.0',
        allVersions: ['1.1.0', '1.0.0'],
        prereleaseVersions: ['2.0.0-rc.2', '2.0.0-rc.1'],
        publishTimes: {
          '1.1.0': minutesAgo(10_000),
          '1.0.0': minutesAgo(20_000),
          '2.0.0-rc.2': minutesAgo(5),
          '2.0.0-rc.1': minutesAgo(10_000),
        },
      })

    it('gates a fresh prerelease even for a stable install', () => {
      // The same attack, one channel over: gating only the stable pool would leave
      // a compromised prerelease reachable by anyone on that channel.
      const decision = run(withPrereleases(), { installed: semver.parse('1.0.0') })

      expect(decision.data.prereleaseVersions).toEqual(['2.0.0-rc.1'])
      expect(decision.withheldTotal).toBe(1)
    })

    it('does not report that hold to a stable install', () => {
      // A stable install is never offered 2.0.0-rc.2, so calling it "held back"
      // would invent an upgrade that was never on the table.
      const decision = run(withPrereleases(), { installed: semver.parse('1.0.0') })

      expect(decision.held).toBeUndefined()
      expect(decision.data.latestVersion).toBe('1.1.0')
    })

    it('does report it to a prerelease install', () => {
      const decision = run(withPrereleases(), { installed: semver.parse('2.0.0-rc.1') })

      expect(decision.held).toMatchObject({ version: '2.0.0-rc.2', count: 1 })
    })

    it('reports the newest withheld version across both channels for a prerelease install', () => {
      const data = parsed({
        latestVersion: '3.0.0',
        allVersions: ['3.0.0', '1.0.0'],
        prereleaseVersions: ['2.0.0-rc.2'],
        publishTimes: {
          '3.0.0': minutesAgo(5),
          '1.0.0': minutesAgo(20_000),
          '2.0.0-rc.2': minutesAgo(10),
        },
      })

      const decision = run(data, { installed: semver.parse('2.0.0-rc.1') })

      // 3.0.0 > 2.0.0-rc.2, and both were withheld.
      expect(decision.held).toMatchObject({ version: '3.0.0', count: 2 })
      expect(decision.withheldTotal).toBe(2)
    })

    it('holds the prerelease that the tag is on, and stays within the channel until then', () => {
      const tagged = (age: number): OfferedVersions => ({
        ...withPrereleases(),
        latestVersion: '3.0.0-beta.1',
        taggedPrerelease: '3.0.0-beta.1',
        publishTimes: {
          '2.0.0-rc.2': minutesAgo(5),
          '2.0.0-rc.1': minutesAgo(10_000),
          '3.0.0-beta.1': minutesAgo(age),
        },
      })
      const onRc = { installed: semver.parse('2.0.0-rc.0'), specifier: '2.0.0-rc.0' }
      const fresh = run(tagged(5), onRc)
      expect(fresh.data).toMatchObject({ latestVersion: '2.0.0-rc.1', taggedPrerelease: undefined })
      expect(fresh.held).toMatchObject({ version: '3.0.0-beta.1', count: 2 })
      expect(fresh.withheldTotal).toBe(2)

      const old = run(tagged(10_000), onRc)
      expect(old.data).toMatchObject({
        latestVersion: '3.0.0-beta.1',
        taggedPrerelease: '3.0.0-beta.1',
      })
      // What the range would have got still counts.
      expect(old.held).toMatchObject({ version: '2.0.0-rc.2', count: 1 })
    })

    it('never falls back onto the prerelease pool when the stable channel empties', () => {
      const data = parsed({
        latestVersion: '2.0.0',
        allVersions: ['2.0.0'],
        prereleaseVersions: ['3.0.0-rc.1'],
        publishTimes: {
          '2.0.0': minutesAgo(5),
          '3.0.0-rc.1': minutesAgo(20_000),
        },
      })

      const decision = run(data, { installed: semver.parse('1.0.0') })

      // 3.0.0-rc.1 is old enough, but a stable install must not be pushed onto
      // the prerelease channel by a cooldown.
      expect(decision.data.latestVersion).toBe('1.0.0')
    })

    it('recomputes on the prerelease channel for a prerelease-only package', () => {
      const data = parsed({
        latestVersion: '1.0.0-rc.3',
        allVersions: [],
        prereleaseVersions: ['1.0.0-rc.3', '1.0.0-rc.2', '1.0.0-rc.1'],
        publishTimes: {
          '1.0.0-rc.3': minutesAgo(5),
          '1.0.0-rc.2': minutesAgo(10_000),
          '1.0.0-rc.1': minutesAgo(20_000),
        },
      })

      const decision = run(data, { installed: semver.parse('1.0.0-rc.1') })

      expect(decision.data.latestVersion).toBe('1.0.0-rc.2')
      expect(decision.held).toMatchObject({ version: '1.0.0-rc.3' })
    })

    it('keeps an absent prerelease pool absent rather than inventing an empty one', () => {
      const decision = run(parsed({ prereleaseVersions: undefined }))

      expect(decision.data.prereleaseVersions).toBeUndefined()
    })
  })

  it('clamps a future publish time to age zero instead of reporting a negative age', () => {
    // A registry clock ahead of ours: correctly withheld, but "-7m ago" is nonsense.
    const data = parsed({
      allVersions: ['1.2.0'],
      publishTimes: { '1.2.0': new Date(NOW + 7 * 60_000).toISOString() },
    })

    const decision = run(data)

    expect(decision.held?.ageMinutes).toBe(0)
  })

  it('counts every withheld version, not just the newest', () => {
    const data = parsed({
      allVersions: ['1.3.0', '1.2.0', '1.0.0'],
      publishTimes: {
        '1.3.0': minutesAgo(1),
        '1.2.0': minutesAgo(5),
        '1.0.0': minutesAgo(20_000),
      },
    })

    const decision = run(data)

    expect(decision.held).toMatchObject({ version: '1.3.0', count: 2 })
  })

  it('withholds a version whose publish time is unknown only when the time is parsable', () => {
    // Positive evidence only: a missing or garbage timestamp keeps the version eligible.
    const data = parsed({
      allVersions: ['1.3.0', '1.2.0', '1.1.0'],
      publishTimes: { '1.3.0': 'not-a-date', '1.2.0': minutesAgo(5) },
    })

    const decision = run(data)

    expect(decision.data.allVersions).toEqual(['1.3.0', '1.1.0'])
    expect(decision.withheldTotal).toBe(1)
    // 1.3.0 is still on offer and is newer than the withheld 1.2.0, so there is
    // nothing the user is missing out on to report.
    expect(decision.held).toBeUndefined()
  })

  it('does not report a fresh backport on a line the project has already moved past', () => {
    // The finding this rule exists for: eslint 8.57.1 published today while the repo
    // is on ^9.11.0. It was withheld, but it was never going to be offered — a
    // [HELD] badge here is a false alarm on a security control.
    const data = parsed({
      latestVersion: '9.12.0',
      allVersions: ['9.12.0', '9.11.0', '8.57.1', '8.57.0'],
      publishTimes: {
        '9.12.0': minutesAgo(10_000),
        '9.11.0': minutesAgo(20_000),
        '8.57.1': minutesAgo(5),
        '8.57.0': minutesAgo(30_000),
      },
    })

    const decision = run(data, { installed: semver.parse('9.11.0'), specifier: '^9.11.0' })

    expect(decision.data.latestVersion).toBe('9.12.0')
    expect(decision.withheldTotal).toBe(1) // still gated, just not announced
    expect(decision.data.allVersions).not.toContain('8.57.1')
    expect(decision.held).toBeUndefined()
  })

  // How security fixes ship: 2.0.0 is out, and the fix for 1.x is published today.
  const freshBackport = () =>
    parsed({
      latestVersion: '2.0.0',
      allVersions: ['2.0.0', '1.0.2', '1.0.1', '1.0.0'],
      publishTimes: {
        '2.0.0': minutesAgo(10_000),
        '1.0.2': minutesAgo(5),
        '1.0.1': minutesAgo(9_000),
        '1.0.0': minutesAgo(20_000),
      },
    })

  it('reports a fresh release in the declared range although a newer major is on offer', () => {
    const decision = run(freshBackport())

    expect(decision.data.latestVersion).toBe('2.0.0')
    expect(decision.held).toMatchObject({ version: '1.0.2', count: 1 })
  })

  it('does not report a fresh release that something newer in the range already replaces', () => {
    const data = freshBackport()
    data.publishTimes = { ...data.publishTimes, '1.0.1': minutesAgo(5), '1.0.2': minutesAgo(9_000) }

    expect(run(data).held).toBeUndefined()
  })

  it('lists every held upgrade, the lowest first', () => {
    const data = freshBackport()
    data.publishTimes = { '2.0.0': minutesAgo(1), '1.0.2': minutesAgo(5), '1.0.1': minutesAgo(9) }

    const decision = run(data)

    expect(decision.held).toMatchObject({ version: '2.0.0', count: 3 })
    expect(decision.heldUpgrades).toEqual([
      { version: '1.0.1', publishedAt: minutesAgo(9), ageMinutes: 9, eligibleInMinutes: 51 },
      { version: '1.0.2', publishedAt: minutesAgo(5), ageMinutes: 5, eligibleInMinutes: 55 },
      { version: '2.0.0', publishedAt: minutesAgo(1), ageMinutes: 1, eligibleInMinutes: 59 },
    ])
  })

  it('does not report a release that the project never takes anyway', () => {
    // ignoreMajor: 2.0.0 would not be offered without the cooldown either.
    const data = freshBackport()
    data.publishTimes = { '2.0.0': minutesAgo(1), '1.0.2': minutesAgo(5) }
    const neverOffered = (version: string) => semver.gte(version, '2.0.0')
    expect(run(data, { neverOffered }).heldUpgrades?.map(({ version }) => version)).toEqual([
      '1.0.2',
    ])

    // Nor a version the range allows but the config doesn't: every 0.0.z is a breaking one.
    const below1 = parsed({
      latestVersion: '0.0.5',
      allVersions: ['0.0.5', '0.0.3'],
      publishTimes: { '0.0.5': minutesAgo(5) },
    })
    const tilde = { installed: semver.parse('0.0.3'), specifier: '~0.0.3' }
    expect(run(below1, tilde).held).toMatchObject({ version: '0.0.5' })
    expect(run(below1, { ...tilde, neverOffered: () => true }).held).toBeUndefined()
  })

  it('lists such releases apart from the held ones, the lowest first', () => {
    const data = freshBackport()
    data.allVersions = ['3.0.0', ...data.allVersions]
    data.publishTimes = { '3.0.0': minutesAgo(1), '2.0.0': minutesAgo(9), '1.0.2': minutesAgo(5) }
    const neverOffered = (version: string) => semver.gte(version, '2.0.0')
    expect(run(data, { neverOffered }).heldMajors).toEqual([
      { version: '2.0.0', publishedAt: minutesAgo(9), ageMinutes: 9, eligibleInMinutes: 51 },
      { version: '3.0.0', publishedAt: minutesAgo(1), ageMinutes: 1, eligibleInMinutes: 59 },
    ])
    expect(run(data).heldMajors).toEqual([])
  })

  it('still reports a hold that is newer than everything on offer', () => {
    const data = parsed({
      latestVersion: '10.0.0',
      allVersions: ['10.0.0', '9.12.0'],
      publishTimes: { '10.0.0': minutesAgo(5), '9.12.0': minutesAgo(10_000) },
    })

    const decision = run(data, { installed: semver.parse('9.11.0'), specifier: '^9.11.0' })

    expect(decision.data.latestVersion).toBe('9.12.0')
    expect(decision.held).toMatchObject({ version: '10.0.0', count: 1 })
  })

  // A version published yesterday is in the project, and the ones around it are as fresh.
  const freshInstalled = (over: Partial<ParsedVersions> = {}) =>
    parsed({
      latestVersion: '3.10.0',
      allVersions: ['3.10.0', '3.9.0', '3.8.0'],
      publishTimes: {
        '3.10.0': minutesAgo(30),
        '3.9.0': minutesAgo(50),
        '3.8.0': minutesAgo(10_000),
      },
      ...over,
    })
  const caret = { installed: semver.parse('3.10.0'), specifier: '^3.10.0' }

  it('says when the installed version is itself inside the window', () => {
    expect(run(freshInstalled(), caret).installed).toEqual({
      version: '3.10.0',
      publishedAt: minutesAgo(30),
      ageMinutes: 30,
      eligibleInMinutes: 30,
    })
    expect(run(freshInstalled(), { ...caret, exemptRanges: ['3.9.0'] }).installed).toBeDefined()
    // Somebody has checked exactly this one.
    expect(run(freshInstalled(), { ...caret, exemptRanges: ['3.10.0'] }).installed).toBe(undefined)
    expect(run(parsed()).installed).toBeUndefined()
    const beta = freshInstalled({ prereleaseVersions: ['4.0.0-beta.1'] })
    beta.publishTimes = { '4.0.0-beta.1': minutesAgo(2) }
    const onBeta = { installed: semver.parse('4.0.0-beta.1'), specifier: '4.0.0-beta.1' }
    expect(run(beta, onBeta).installed).toMatchObject({ version: '4.0.0-beta.1', ageMinutes: 2 })
  })

  it('never reports a version older than the installed one', () => {
    const decision = run(freshInstalled(), caret)

    expect(decision.withheldTotal).toBe(2)
    expect(decision.held).toBeUndefined()
    expect(decision.heldUpgrades).toEqual([])
  })

  it('reports what is newer when the installed version is fresh itself', () => {
    const data = freshInstalled({
      latestVersion: '4.0.0',
      allVersions: ['4.0.0', '3.10.0', '3.9.0', '3.8.0'],
    })
    data.publishTimes = { ...data.publishTimes, '4.0.0': minutesAgo(1) }

    expect(run(data, caret).heldUpgrades?.map(({ version }) => version)).toEqual(['4.0.0'])
  })

  it('does not report a release older than the prerelease on offer', () => {
    // On the prerelease channel the newest of both channels is what a project is offered.
    const data = parsed({
      latestVersion: '1.2.0',
      allVersions: ['1.2.0', '1.0.2'],
      prereleaseVersions: ['3.0.0-rc.1', '1.0.0-beta.1'],
      publishTimes: { '1.2.0': minutesAgo(5) },
    })
    const beta = { installed: semver.parse('1.0.0-beta.1'), specifier: '~1.0.0-beta.1' }

    expect(run(data, beta).held).toBeUndefined()
    // Without the rc it is the newest one.
    expect(run({ ...data, prereleaseVersions: ['1.0.0-beta.1'] }, beta).held).toMatchObject({
      version: '1.2.0',
    })
  })

  it('reports every hold when the effective latest is an unparsable tag', () => {
    // Nothing to compare against, so filtering would silently drop real holds.
    const data = parsed({
      latestVersion: '1.2.0',
      allVersions: ['1.2.0', '1.1.0'],
      publishTimes: { '1.2.0': minutesAgo(5), '1.1.0': minutesAgo(1) },
    })

    const decision = run(data, { installed: null, specifier: 'latest' })

    expect(decision.data.latestVersion).toBe('latest')
    expect(decision.held).toMatchObject({ version: '1.2.0', count: 2 })
  })
})

describe('versions exempt from the cooldown', () => {
  it('offers an exempt version however fresh it is, and still withholds the others', () => {
    const data = parsed({
      latestVersion: '1.3.0',
      allVersions: ['1.3.0', '1.2.0', '1.1.0', '1.0.0'],
      publishTimes: {
        '1.3.0': minutesAgo(1),
        '1.2.0': minutesAgo(5),
        '1.1.0': minutesAgo(10_000),
        '1.0.0': minutesAgo(20_000),
      },
    })
    const { data: gated, held } = run(data, { exemptRanges: ['1.2.0 || 9.9.9'] })
    expect(gated.latestVersion).toBe('1.2.0')
    expect(gated.allVersions).toEqual(['1.2.0', '1.1.0', '1.0.0'])
    expect(held?.version).toBe('1.3.0')
    // The packument is shared by every declaration of the package: never edited in place.
    expect(data.publishTimes).toHaveProperty(['1.2.0'])
  })

  // What Yarn does with the same entries: a range reaches a prerelease only by naming one of the
  // same version. pnpm and Bun take exact versions only.
  it.each([
    ['2.0.0-rc.2', '2.0.0-rc.2'],
    ['^2.0.0-rc.1', '2.0.0-rc.3'],
    ['^2.0.0', '2.0.0-rc.1'],
    ['>=1.0.0', '2.0.0-rc.1'],
    ['2.x', '2.0.0-rc.1'],
    ['*', '2.0.0-rc.1'],
  ])('exempting %s of a package with prereleases offers %s', (range, latest) => {
    const data = parsed({
      latestVersion: '2.0.0-rc.3',
      allVersions: [],
      prereleaseVersions: ['2.0.0-rc.3', '2.0.0-rc.2', '2.0.0-rc.1'],
      publishTimes: {
        '2.0.0-rc.3': minutesAgo(1),
        '2.0.0-rc.2': minutesAgo(5),
        '2.0.0-rc.1': minutesAgo(10_000),
      },
    })
    const prerelease = { installed: semver.parse('2.0.0-rc.1'), specifier: '^2.0.0-rc.1' }
    expect(run(data, { ...prerelease, exemptRanges: [range] }).data.latestVersion).toBe(latest)
  })

  it('has nothing to exempt from a registry without publish times', () => {
    const data = parsed({ publishTimes: undefined })
    expect(run(data, { exemptRanges: ['1.2.0'] }).data).toBe(data)
  })
})

describe('versionsInCooldown', () => {
  const versions = ['1.0.0', '1.1.0', '1.2.0', '1.3.0']
  const old = '2020-01-01T00:00:00.000Z'
  const fresh = new Date().toISOString()
  const times = { '1.0.0': old, '1.1.0': fresh, '1.2.0': fresh }

  it('has the versions inside the window, without the exempt ones and those without a time', () => {
    const window = { minimumReleaseAgeMinutes: WINDOW }
    expect([...versionsInCooldown(versions, times, window)]).toEqual(['1.1.0', '1.2.0'])
    const exempting = { ...window, exemptRanges: ['1.2.0'] }
    expect([...versionsInCooldown(versions, times, exempting)]).toEqual(['1.1.0'])
    expect(versionsInCooldown(versions, undefined, window).size).toBe(0)
  })

  it('has none without a cooldown', () => {
    expect(versionsInCooldown(versions, times, { minimumReleaseAgeMinutes: 0 }).size).toBe(0)
  })
})

describe('releaseAgeExemption', () => {
  it.each([
    ['react', ['react'], 'all'],
    ['@myorg/ui', ['@myorg/*'], 'all'],
    ['react', ['vue', '@myorg/*'], []],
    ['webpack', ['webpack@4.47.0 || 5.102.1'], ['4.47.0 || 5.102.1']],
    ['webpack', ['webpack@4.47.0', 'webpack@5.102.1'], ['4.47.0', '5.102.1']],
    ['webpack', ['webpack@4.47.0', 'web*'], 'all'],
    ['@myorg/tool-a', ['@myorg/tool-*@1.2.3'], ['1.2.3']],
    ['webpack-cli', ['webpack@4.47.0'], []],
    // A version that was forgotten is not every version.
    ['webpack', ['webpack@'], []],
    // pnpm's `!name` takes a package back out of a pattern, wherever in the list it is.
    ['@myorg/ui', ['!@myorg/ui', '@myorg/*'], []],
    ['@myorg/api', ['@myorg/*', '!@myorg/ui'], 'all'],
    ['react', [], []],
  ] as const)('exempts %s under %j: %j', (name, entries, expected) => {
    expect(releaseAgeExemption(name, entries)).toEqual(expected)
  })
})

describe('takeEarlyHint', () => {
  const file = 'pnpm-workspace.yaml'
  const pnpm = { key: 'minimumReleaseAgeExclude', file, takesVersions: true }
  const npm = { key: 'min-release-age-exclude', file: '~/.npmrc', takesVersions: false }
  const inup = { ...pnpm, file: 'the inup config file' }
  const at = (ageMinutes: number, version = '19.0.1') => ({ version, ageMinutes })

  it('says what to add where, by version if the package manager takes one', () => {
    expect(takeEarlyHint('@myorg/ui', at(5, '1.0.1'), pnpm)).toBe(
      'add "@myorg/ui@1.0.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml'
    )
    expect(takeEarlyHint('react', at(5), npm)).toBe(
      'add "react" to min-release-age-exclude in ~/.npmrc'
    )
  })

  it("names the package manager's list too when its own cooldown refuses the version", () => {
    const install = { minutes: 60, exclude: [], excludeSetting: npm }
    expect(takeEarlyHint('react', at(5), inup, install)).toBe(
      'add "react@19.0.1" to minimumReleaseAgeExclude in the inup config file and "react" to min-release-age-exclude in ~/.npmrc'
    )
    expect(takeEarlyHint('react', at(59), inup, { ...install, excludeSetting: pnpm })).toBe(
      'add "react@19.0.1" to minimumReleaseAgeExclude in the inup config file and "react@19.0.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml'
    )
  })

  it.each([
    ['is old enough for it', 60, []],
    ['is exempt there by name', 5, ['re*']],
    ['is exempt there by version', 5, ['react@19.0.0 || 19.0.1']],
  ])('names only one list when the version %s', (_, age, exclude) => {
    const install = { minutes: 60, exclude, excludeSetting: npm }
    expect(takeEarlyHint('react', at(age), inup, install)).toBe(
      'add "react@19.0.1" to minimumReleaseAgeExclude in the inup config file'
    )
  })

  it('names both when another version is exempt there', () => {
    const install = { minutes: 60, exclude: ['react@19.0.0'], excludeSetting: npm }
    expect(takeEarlyHint('react', at(5), inup, install)).toContain('in ~/.npmrc')
  })
})

describe('packagesWithHolds', () => {
  const held = { version: '2.0.0', publishedAt: minutesAgo(5), ageMinutes: 5, count: 1 }

  it('keeps every declaration site, in order, narrowed to a present hold', () => {
    const packages = [
      { name: 'a', isOutdated: false, heldByCooldown: held },
      { name: 'b', isOutdated: true },
      { name: 'a', isOutdated: false, heldByCooldown: held },
    ]

    const result = packagesWithHolds(packages)

    expect(result).toHaveLength(2)
    expect(result.map((p) => p.heldByCooldown.version)).toEqual(['2.0.0', '2.0.0'])
  })

  it('is empty when nothing was held', () => {
    expect(packagesWithHolds([{ name: 'a', isOutdated: true }])).toEqual([])
  })
})

describe('countHeldPackages', () => {
  const held = { version: '2.0.0', publishedAt: minutesAgo(5), ageMinutes: 5, count: 1 }

  it('counts unique names, so a workspace-wide hold is one thing to review', () => {
    const packages = [
      { name: 'axios', isOutdated: false, heldByCooldown: held },
      { name: 'axios', isOutdated: false, heldByCooldown: held },
      { name: 'axios', isOutdated: false, heldByCooldown: held },
    ]

    expect(countHeldPackages(packages)).toBe(1)
  })

  it('hiddenOnly drops packages that already have a row of their own', () => {
    const packages = [
      { name: 'fully-held', isOutdated: false, heldByCooldown: held },
      { name: 'partially-held', isOutdated: true, heldByCooldown: held },
      { name: 'plain', isOutdated: true },
    ]

    expect(countHeldPackages(packages)).toBe(2)
    expect(countHeldPackages(packages, { hiddenOnly: true })).toBe(1)
  })

  it('is zero when the cooldown held nothing', () => {
    expect(countHeldPackages([{ name: 'a', isOutdated: true }])).toBe(0)
    expect(countHeldPackages([])).toBe(0)
  })
})

describe('buildCooldownHold', () => {
  it('describes the first (newest) entry and counts the rest', () => {
    const hold = buildCooldownHold(
      [
        { version: '2.0.0', publishedAt: minutesAgo(5) },
        { version: '1.9.0', publishedAt: minutesAgo(30) },
      ],
      NOW,
      WINDOW
    )

    expect(hold).toEqual({
      version: '2.0.0',
      publishedAt: minutesAgo(5),
      ageMinutes: 5,
      eligibleInMinutes: 55,
      count: 2,
    })
  })

  it('reports how long is left, rounded up so a hold never says zero', () => {
    // "so when can I have it?" is the next question, and the reader should not have to
    // subtract an age from a window somebody else configured.
    const hold = buildCooldownHold([{ version: '2.0.0', publishedAt: minutesAgo(5) }], NOW, 1440)

    expect(hold).toMatchObject({ ageMinutes: 5, eligibleInMinutes: 1435 })
  })

  it('never reports a negative wait for a version already past the window', () => {
    // Reachable through an exemption or a clock that moved: the number is a snapshot, and
    // "-20m left" is worse than saying it clears immediately.
    const hold = buildCooldownHold([{ version: '2.0.0', publishedAt: minutesAgo(80) }], NOW, 60)

    expect(hold?.eligibleInMinutes).toBe(0)
  })

  it('returns undefined for an empty set rather than a zero-count sentinel', () => {
    expect(buildCooldownHold([], NOW, WINDOW)).toBeUndefined()
  })
})
