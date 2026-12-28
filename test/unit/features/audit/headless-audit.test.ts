import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ fetchVulnerabilities: vi.fn() }))

vi.mock('../../../../src/features/audit/vulnerability-checker', () => ({
  fetchVulnerabilities: mocks.fetchVulnerabilities,
}))

import { auditVulnerabilities, upgradeClears } from '../../../../src/features/audit'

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

describe('auditVulnerabilities', () => {
  const pkg = {
    name: 'axios',
    currentVersion: '^0.27.0',
    rangeVersion: '0.27.2',
    latestVersion: '1.16.1',
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
    isOutdated: true,
    hasRangeUpdate: true,
    hasMajorUpdate: true,
  } as any

  beforeEach(() => vi.clearAllMocks())

  it('returns an empty map when there is nothing outdated', async () => {
    const result = await auditVulnerabilities([], Promise.resolve(new Map()))
    expect(result.size).toBe(0)
  })

  it('aggregates per-advisory fix verdicts with AND across advisories', async () => {
    const advisories = Promise.resolve(
      new Map([
        [
          'axios@^0.27.0',
          {
            packageName: 'axios',
            highestSeverity: 'high',
            vulnerabilities: [
              { id: 1, title: 'A', severity: 'high', url: 'u1', vulnerable_versions: '<1.0.0' },
              {
                id: 2,
                title: 'B',
                severity: 'moderate',
                url: 'u2',
                vulnerable_versions: '>=0.0.1',
              },
            ],
          },
        ],
      ])
    )

    const result = await auditVulnerabilities([pkg], advisories as any)
    const summary = result.get(pkg)!

    expect(summary.count).toBe(2)
    expect(summary.highestSeverity).toBe('high')
    // Advisory B (>=0.0.1) affects every target, so neither aggregate can be a full fix.
    expect(summary.fixedByRange).toBe(false)
    expect(summary.fixedByLatest).toBe(false)
    expect(summary.advisories[0]).toMatchObject({ id: 1, fixedByLatest: true, fixedByRange: false })
    expect(summary.advisories[1]).toMatchObject({
      id: 2,
      fixedByLatest: false,
      fixedByRange: false,
    })
  })

  it('summarizes the pre-fetched advisories', async () => {
    const advisories = Promise.resolve(
      new Map([
        [
          'axios@^0.27.0',
          {
            packageName: 'axios',
            highestSeverity: 'high',
            vulnerabilities: [
              {
                id: 1,
                title: 'SSRF',
                severity: 'high',
                url: 'https://example.test/1',
                vulnerable_versions: '<1.0.0',
              },
            ],
          },
        ],
      ])
    )

    const result = await auditVulnerabilities([pkg], advisories as any)

    expect(result.get(pkg)?.count).toBe(1)
    expect(result.get(pkg)?.fixedByLatest).toBe(true)
  })

  it('names the fix that the cooldown holds back, for a package with nothing on offer', async () => {
    const heldUpgrades = [{ version: '1.0.1', takeEarly: 'add it' }]
    const onHold = {
      ...pkg,
      name: 'vuln',
      currentVersion: '^1.0.0',
      rangeVersion: '^1.0.0',
      latestVersion: '1.0.0',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      heldUpgrades,
    }
    const vulnerable = (vulnerable_versions: string) =>
      Promise.resolve(
        new Map([
          [
            'vuln@^1.0.0',
            {
              packageName: 'vuln',
              highestSeverity: 'critical',
              vulnerabilities: [
                { id: 1, title: 'A', severity: 'critical', url: 'u1', vulnerable_versions },
              ],
            },
          ],
        ])
      ) as any

    const fixed = await auditVulnerabilities([onHold], vulnerable('<1.0.1'))
    expect(fixed.get(onHold)).toMatchObject({
      fixedByRange: false,
      fixedByLatest: false,
      heldFix: { version: '1.0.1', clears: 1 },
    })
    const open = await auditVulnerabilities([onHold], vulnerable('<2.0.0'))
    expect(open.get(onHold)).not.toHaveProperty('heldFix')
  })

  it('claims no fix when the newest version old enough is older than the installed one', async () => {
    const fresh = {
      ...pkg,
      name: 'fresh',
      currentVersion: '~2.0.0',
      rangeVersion: '~2.0.0',
      latestVersion: '1.0.2',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
    }
    const advisory = { id: 1, title: 'A', severity: 'high', url: 'u1' }
    const found = {
      packageName: 'fresh',
      highestSeverity: 'high',
      vulnerabilities: [{ ...advisory, vulnerable_versions: '>=2.0.0 <3.0.1' }],
    }
    const result = await auditVulnerabilities(
      [fresh],
      Promise.resolve(new Map([['fresh@~2.0.0', found]])) as any
    )

    expect(result.get(fresh)).toMatchObject({
      fixedByRange: false,
      fixedByLatest: false,
      advisories: [{ fixedByRange: false, fixedByLatest: false }],
    })
  })

  it('omits packages with no advisories', async () => {
    const result = await auditVulnerabilities([pkg], Promise.resolve(new Map()))
    expect(result.size).toBe(0)
  })

  it('summarizes every manifest of a package and skips advisory-free entries', async () => {
    const duplicate = { ...pkg, packageJsonPath: '/repo/packages/b/package.json' }
    const quiet = { ...pkg, name: 'left-pad' }
    const advisories = Promise.resolve(
      new Map([
        [
          'axios@^0.27.0',
          {
            packageName: 'axios',
            highestSeverity: 'high',
            vulnerabilities: [
              { id: 1, title: 'A', severity: 'high', url: 'u1', vulnerable_versions: '<1.0.0' },
            ],
          },
        ],
        // An entry with no vulnerabilities must be skipped, not summarized.
        [
          'left-pad@^0.27.0',
          { packageName: 'left-pad', highestSeverity: 'low', vulnerabilities: [] },
        ],
      ])
    )

    const result = await auditVulnerabilities([pkg, duplicate, quiet], advisories as any)

    // Both axios manifests summarized.
    expect(result.has(pkg)).toBe(true)
    expect(result.has(duplicate)).toBe(true)
    expect(result.has(quiet)).toBe(false)
  })

  it('matches each declaration on its own version, not just its name', async () => {
    const upgraded = { ...pkg, currentVersion: '^1.16.0', packageJsonPath: '/repo/b/package.json' }
    const advisories = Promise.resolve(
      new Map([
        [
          'axios@^0.27.0',
          {
            packageName: 'axios',
            highestSeverity: 'high',
            vulnerabilities: [
              { id: 1, title: 'A', severity: 'high', url: 'u1', vulnerable_versions: '<1.0.0' },
            ],
          },
        ],
      ])
    )

    const result = await auditVulnerabilities([pkg, upgraded], advisories as any)

    expect(result.has(pkg)).toBe(true)
    expect(result.has(upgraded)).toBe(false)
  })
})
