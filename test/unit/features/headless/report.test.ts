import { describe, expect, it } from 'vitest'
import { type HeadlessVulnerability, KnownAdvisories } from '../../../../src/features/audit'
import {
  buildHeadlessReport,
  renderNothingUpgraded,
  renderPlainReport,
  unofferedFixLines,
} from '../../../../src/features/headless/report'
import { HEADLESS_SCHEMA_VERSION } from '../../../../src/features/headless/types'
import type { NotOffered, PackageInfo } from '../../../../src/shared/types'
import { makePackageInfo } from '../../../fixtures/package-info-factory'

const vulnerability = (overrides?: Partial<HeadlessVulnerability>): HeadlessVulnerability => ({
  count: 2,
  highestSeverity: 'high',
  fixedByRange: false,
  fixedByLatest: false,
  advisories: [],
  ...overrides,
})

describe('buildHeadlessReport', () => {
  it('summarizes totals and maps each outdated package', () => {
    const outdatedPkg = makePackageInfo({ deprecated: 'use other', enginesNode: '>=18' })
    const currentPkg = makePackageInfo({ name: 'fresh', isOutdated: false, hasMajorUpdate: false })
    const vulns: Map<PackageInfo, HeadlessVulnerability> = new Map([[outdatedPkg, vulnerability()]])

    const report = buildHeadlessReport([outdatedPkg, currentPkg], [outdatedPkg], vulns)

    expect(report.schemaVersion).toBe(HEADLESS_SCHEMA_VERSION)
    expect(report.summary).toEqual({
      total: 2,
      outdated: 1,
      major: 1,
      vulnerable: 1,
      heldFixes: 0,
      heldByCooldown: 0,
      failed: 0,
      auditFailed: 0,
      unreadable: 0,
      unreadableFolders: 0,
      skipped: 0,
      applied: 0,
    })
    expect(report.outdated[0]).toMatchObject({
      name: 'test-pkg',
      current: '^1.0.0',
      latest: '2.0.0',
      deprecated: 'use other',
      enginesNode: '>=18',
      vulnerability: expect.objectContaining({ highestSeverity: 'high' }),
    })
  })

  it('omits optional fields when absent', () => {
    const pkg = makePackageInfo()

    const report = buildHeadlessReport([pkg], [pkg], new Map())

    expect(report.outdated[0]).not.toHaveProperty('deprecated')
    expect(report.outdated[0]).not.toHaveProperty('vulnerability')
    expect(report.outdated[0]).not.toHaveProperty('catalog')
  })

  it('flags ignoreMajor-suppressed entries and omits the flag otherwise', () => {
    const suppressed = makePackageInfo({ hasMajorUpdate: false, majorIgnored: true })
    const normal = makePackageInfo({ name: 'plain' })

    const report = buildHeadlessReport([suppressed, normal], [suppressed, normal], new Map())

    expect(report.outdated[0]).toMatchObject({ majorIgnored: true, hasMajorUpdate: false })
    expect(report.outdated[1]).not.toHaveProperty('majorIgnored')
  })

  it('includes the pnpm catalog for catalog-sourced entries', () => {
    const pkg = makePackageInfo({
      packageJsonPath: '/repo/pnpm-workspace.yaml',
      catalog: 'react19',
    })

    const report = buildHeadlessReport([pkg], [pkg], new Map())

    expect(report.outdated[0]).toMatchObject({
      catalog: 'react19',
      packageJsonPath: '/repo/pnpm-workspace.yaml',
    })
  })
})

describe('renderNothingUpgraded', () => {
  it('gives each reason once, with the first five packages it is for', () => {
    const majors = [...'abcdefg'].map((name) => makePackageInfo({ name }))
    const again = makePackageInfo({ name: 'a', packageJsonPath: '/repo/b/package.json' })
    const peer = makePackageInfo({ name: 'react', type: 'peerDependencies' })
    const patched = makePackageInfo({ name: 'next', heldByPatch: 'next@16.3.5' })
    expect(renderNothingUpgraded([peer, ...majors, again, patched], 'patch')).toBe(
      [
        'Nothing was upgraded:',
        '  a peer range, which --apply never writes: react',
        '  outside --target patch: a, b, c, d, e (+2 more)',
        '  tied to its version by a pnpm patch: next',
      ].join('\n')
    )
  })
})

describe('renderPlainReport', () => {
  it('does not call dependencies up to date that it could not see', () => {
    const unreadable = ['a', 'b'].map((name) => ({ packageJsonPath: name, reason: 'bad JSON' }))
    expect(renderPlainReport([], new Map(), [], { unreadable })).toBe(
      'No updates found, but 2 package.json file(s) could not be read.'
    )
  })

  it('says both when lookups failed as well', () => {
    const failed = makePackageInfo({ name: 'gone', isOutdated: false, lookupFailed: true })
    const unreadable = [{ packageJsonPath: 'a', reason: 'bad JSON' }]
    expect(renderPlainReport([], new Map(), [failed], { unreadable })).toBe(
      'No updates found, but 1 package(s) could not be checked and 1 package.json file(s) could not be read.'
    )
  })

  it('reports an up-to-date project in one line', () => {
    expect(renderPlainReport([], new Map())).toBe(
      'All dependencies are up to date — no upgrades needed.'
    )
  })

  it('lists each outdated package with markers and a recap', () => {
    const pkg = makePackageInfo({ deprecated: 'gone' })

    const text = renderPlainReport([pkg], new Map())

    expect(text).toContain('test-pkg  ^1.0.0 → 2.0.0  [dependencies] (major)  [deprecated]')
    expect(text).toContain('1 package(s) outdated across 1 file(s).')
  })

  it('omits the major marker for in-range-only updates', () => {
    const pkg = makePackageInfo({ hasMajorUpdate: false })

    const text = renderPlainReport([pkg], new Map())

    expect(text).toContain('test-pkg')
    expect(text).not.toContain('(major)')
  })

  it('calls an update major only when it is breaking', () => {
    const marked = (currentVersion: string, latestVersion: string) =>
      renderPlainReport([makePackageInfo({ currentVersion, latestVersion })], new Map()).split(
        '\n'
      )[0]

    expect(marked('~1.2.0', '1.9.0')).toBe(
      'test-pkg  ~1.2.0 → 1.9.0  [dependencies] (outside its range)'
    )
    expect(marked('~1.2.0', '2.0.0')).toContain('(major)')
    expect(marked('0.2.0', '0.3.0')).toContain('(major)')
  })

  it('points the arrow at the in-range target for ignoreMajor-suppressed entries', () => {
    const pkg = makePackageInfo({
      hasMajorUpdate: false,
      majorIgnored: true,
      rangeVersion: '1.2.0',
    })

    const text = renderPlainReport([pkg], new Map())

    expect(text).toContain('test-pkg  ^1.0.0 → 1.2.0  [dependencies]')
    expect(text).not.toContain('(major)')
  })

  it('tags vulnerabilities with the cheapest fixing action', () => {
    const byRange = makePackageInfo({ name: 'range-fix' })
    const byLatest = makePackageInfo({ name: 'latest-fix' })
    const unfixed = makePackageInfo({ name: 'still-vuln' })
    const vulns: Map<PackageInfo, HeadlessVulnerability> = new Map([
      [byRange, vulnerability({ fixedByRange: true, fixedByLatest: true, count: 1 })],
      [byLatest, vulnerability({ fixedByLatest: true })],
      [unfixed, vulnerability()],
    ])

    const text = renderPlainReport([byRange, byLatest, unfixed], vulns)

    expect(text).toContain('[vuln: 1 high → fixed by range upgrade]')
    expect(text).toContain('[vuln: 2 high → fixed by latest]')
    expect(text).toContain('[vuln: 2 high → not fixed by upgrade]')
    expect(text).toContain('3 with known vulnerabilities')

    const unknown = new Map([[unfixed, vulnerability({ fixUnknown: true })]])
    expect(renderPlainReport([unfixed], unknown)).toContain(
      '[vuln: 2 high → not checked whether an upgrade fixes it]'
    )
  })
})

describe('release-age cooldown reporting', () => {
  const hold = (version: string, ageMinutes: number, count = 1, eligibleInMinutes = 60) => ({
    version,
    publishedAt: '2024-06-01T00:00:00.000Z',
    ageMinutes,
    eligibleInMinutes,
    count,
  })

  it('lists a fully-held package even though it is not outdated', () => {
    // The critical case: every newer version is inside the window, so the package
    // is not outdated and appears nowhere in `outdated`. Without the top-level
    // array it would be indistinguishable from genuinely up to date.
    const heldPkg = makePackageInfo({
      name: 'held-only',
      isOutdated: false,
      hasMajorUpdate: false,
      heldByCooldown: hold('2.1.0', 30),
    })

    const report = buildHeadlessReport([heldPkg], [], new Map())

    expect(report.summary.heldByCooldown).toBe(1)
    expect(report.heldByCooldown).toEqual([
      {
        name: 'held-only',
        current: '^1.0.0',
        type: 'dependencies',
        packageJsonPath: '/repo/package.json',
        version: '2.1.0',
        publishedAt: '2024-06-01T00:00:00.000Z',
        ageMinutes: 30,
        eligibleInMinutes: 60,
        count: 1,
      },
    ])
  })

  it('also carries the hold inline on an outdated entry', () => {
    const pkg = makePackageInfo({ heldByCooldown: hold('3.0.0', 10, 2) })

    const report = buildHeadlessReport([pkg], [pkg], new Map())

    expect(report.outdated[0].heldByCooldown).toEqual(hold('3.0.0', 10, 2))
    expect(report.heldByCooldown).toHaveLength(1)
  })

  it('reports an empty array and a zero count when the cooldown is off', () => {
    const report = buildHeadlessReport([makePackageInfo()], [makePackageInfo()], new Map())

    expect(report.summary.heldByCooldown).toBe(0)
    expect(report.heldByCooldown).toEqual([])
  })

  it('never claims "up to date" in the plain report while a version is held', () => {
    const heldPkg = makePackageInfo({
      name: 'held-only',
      isOutdated: false,
      heldByCooldown: hold('2.1.0', 90),
    })

    const output = renderPlainReport([], new Map(), [heldPkg])

    expect(output).toContain('Held by release-age cooldown (1)')
    expect(output).toContain('held-only  2.1.0  published 1h ago, 1h left')
  })

  it('appends the cooldown recap after the outdated list', () => {
    const pkg = makePackageInfo({ heldByCooldown: hold('3.0.0', 2880, 3) })

    const output = renderPlainReport([pkg], new Map(), [pkg])

    expect(output).toContain('1 package(s) outdated')
    expect(output).toContain('test-pkg  3.0.0  published 2d ago, 1h left (+2 more)')
  })

  it('counts unique packages in the summary, not per-workspace entries', () => {
    // A workspace repo yields one entry per location. The hold is a property of the
    // published package, so five locations is still one thing to think about.
    const inWorkspace = (path: string) =>
      makePackageInfo({
        name: 'semver',
        isOutdated: false,
        packageJsonPath: path,
        heldByCooldown: hold('7.8.5', 60),
      })
    const all = [
      inWorkspace('/repo/package.json'),
      inWorkspace('/repo/apps/web/package.json'),
      inWorkspace('/repo/apps/api/package.json'),
    ]

    const report = buildHeadlessReport(all, [], new Map())

    expect(report.summary.heldByCooldown).toBe(1)
    // The array still names every location — that detail is real and worth keeping.
    expect(report.heldByCooldown).toHaveLength(3)
    expect(report.heldByCooldown.map((h) => h.packageJsonPath)).toEqual([
      '/repo/package.json',
      '/repo/apps/web/package.json',
      '/repo/apps/api/package.json',
    ])
  })

  it('collapses per-workspace duplicates into one line in the plain report', () => {
    const inWorkspace = (path: string) =>
      makePackageInfo({
        name: 'semver',
        isOutdated: false,
        packageJsonPath: path,
        heldByCooldown: hold('7.8.5', 60),
      })
    const all = [inWorkspace('/repo/package.json'), inWorkspace('/repo/apps/web/package.json')]

    const output = renderPlainReport([], new Map(), all)

    expect(output).toContain('Held by release-age cooldown (1):')
    expect(output.match(/semver {2}7\.8\.5/g)).toHaveLength(1)
  })

  it('keeps distinct held versions of the same package on separate lines', () => {
    const all = [
      makePackageInfo({ name: 'semver', isOutdated: false, heldByCooldown: hold('7.8.5', 60) }),
      makePackageInfo({ name: 'semver', isOutdated: false, heldByCooldown: hold('8.0.0', 30) }),
    ]

    const output = renderPlainReport([], new Map(), all)

    expect(output).toContain('Held by release-age cooldown (2):')
    expect(output).toContain('semver  7.8.5')
    expect(output).toContain('semver  8.0.0')
  })

  it('renders sub-hour ages in minutes', () => {
    const pkg = makePackageInfo({ heldByCooldown: hold('3.0.0', 45) })

    expect(renderPlainReport([pkg], new Map(), [pkg])).toContain('published 45m ago')
  })

  it('leaves the remaining time off a hold that clears on the next run', () => {
    // ", 0m left" on a line that exists to say the version is being withheld reads as a
    // contradiction; the absence of the clause is the honest form.
    const pkg = makePackageInfo({ heldByCooldown: hold('3.0.0', 1440, 1, 0) })

    const output = renderPlainReport([pkg], new Map(), [pkg])

    expect(output).toContain('published 1d ago')
    expect(output).not.toContain('left')
  })

  it('omits the cooldown recap entirely when nothing is held', () => {
    expect(renderPlainReport([], new Map(), [makePackageInfo({ isOutdated: false })])).toBe(
      'All dependencies are up to date — no upgrades needed.'
    )
  })
})

describe('vulnerabilities behind the cooldown', () => {
  const cooldown = {
    minimumReleaseAge: 10080,
    source: 'pnpm-workspace.yaml',
    publishTimesAvailable: true,
  }
  const heldAt = (version: string) => ({
    version,
    publishedAt: '2026-08-09T11:00:00Z',
    ageMinutes: 60,
    eligibleInMinutes: 60,
  })
  const onHold = (overrides?: Partial<PackageInfo>) =>
    makePackageInfo({
      name: 'vuln',
      isOutdated: false,
      heldByCooldown: { ...heldAt('1.0.1'), count: 1 },
      ...overrides,
    })
  const heldFix = { ...heldAt('1.0.1'), takeEarly: 'exempt it', clears: 2 }
  const fixIsHeld = vulnerability({ heldFix })

  it('counts a package once, however many files declare it', () => {
    const all = [onHold(), onHold({ packageJsonPath: '/repo/b/package.json' })]
    const report = buildHeadlessReport(all, [], new Map(all.map((pkg) => [pkg, fixIsHeld])))

    expect(report.summary).toMatchObject({ vulnerable: 2, heldFixes: 1, heldByCooldown: 1 })
    expect(report.heldByCooldown.map((entry) => entry.vulnerability)).toEqual([
      fixIsHeld,
      fixIsHeld,
    ])
  })

  it('knows of no held fix without an audit', () => {
    expect(buildHeadlessReport([onHold()], [], null).summary).toMatchObject({
      vulnerable: null,
      heldFixes: null,
    })
  })

  it('puts the held fix under the recap, and names each held package in one block', () => {
    const outdated = makePackageInfo({ name: 'stale' })
    const held = onHold()
    const other = onHold({ name: 'other' })
    const all = [outdated, held, other]
    const text = renderPlainReport([outdated], new Map([[held, fixIsHeld]]), all, { cooldown })

    expect(text.split('\n\n')).toEqual([
      expect.stringMatching(/^stale /),
      '1 package(s) outdated across 1 file(s).',
      expect.stringMatching(/^1 package\(s\) have a known vulnerability .* exempt it\.$/s),
      expect.stringMatching(/^Held by release-age cooldown \(1\):\n {2}other .*$/),
    ])
  })

  it('names a vulnerable version that is fresh itself in one block, and in one JSON list', () => {
    const { version: _, ...age } = {
      version: '1.0.0',
      publishedAt: '2026-01-01T00:00:00.000Z',
      ageMinutes: 60,
      eligibleInMinutes: 60,
    }
    const fresh = onHold({ installedInCooldown: { version: '1.0.0', ...age } })
    const found = new Map([[fresh, vulnerability()]])
    const report = buildHeadlessReport([fresh], [], found, { cooldown })
    expect(report.vulnerableWithoutUpdate).toMatchObject([
      { name: fresh.name, reason: 'noFix', installedInCooldown: age },
    ])
    expect(report.vulnerableWithoutUpdate[0].installedInCooldown).toEqual(age)
    // Without a vulnerability it is only new, and in no list.
    expect(buildHeadlessReport([fresh], [], new Map()).vulnerableWithoutUpdate).toEqual([])

    const text = renderPlainReport([], found, [fresh], { cooldown })
    expect(text.split('\n')).toEqual([
      expect.stringContaining('no upgrade on offer fixes, in a version that is itself inside'),
      `  ${fresh.name}  ^1.0.0  [vuln: 2 high → not fixed by 1.0.1, which is held back]  published 1h ago`,
      'Consider an older version until there is a fix.',
    ])
  })

  it('keeps the failed lookups in the headline', () => {
    const held = onHold()
    const failed = makePackageInfo({ name: 'gone', isOutdated: false, lookupFailed: true })
    const text = renderPlainReport([], new Map([[held, fixIsHeld]]), [held, failed], { cooldown })

    expect(text).toMatch(
      /^No updates found, but 1 package\(s\) could not be checked\.\n\n1 package\(s\) have/
    )
  })

  it('marks a held package that no version fixes, in whichever file it is', () => {
    const all = [onHold({ currentVersion: '^1.0.1-rc.1' }), onHold(), onHold()]
    const text = renderPlainReport([], new Map([[all[1], vulnerability()]]), all, { cooldown })

    expect(text).toContain('Held by release-age cooldown (1):')
    expect(text).toContain('1h left  [vuln: 2 high → not fixed by 1.0.1]')
  })
})

describe('failed lookup reporting', () => {
  const failedAt = (name: string, path: string, overrides?: Partial<PackageInfo>) =>
    makePackageInfo({
      name,
      packageJsonPath: path,
      rangeVersion: 'unknown',
      latestVersion: 'unknown',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      lookupFailed: true,
      ...overrides,
    })

  it('lists every failed location and counts unique packages', () => {
    const all = [
      failedAt('@private/sdk', '/repo/package.json'),
      failedAt('@private/sdk', '/repo/apps/web/package.json'),
      failedAt('react', '/repo/pnpm-workspace.yaml', { catalog: 'default' }),
      makePackageInfo({ name: 'fresh', isOutdated: false }),
    ]

    const report = buildHeadlessReport(all, [], new Map())

    expect(report.summary.failed).toBe(2)
    expect(report.failed).toEqual([
      {
        name: '@private/sdk',
        current: '^1.0.0',
        type: 'dependencies',
        packageJsonPath: '/repo/package.json',
      },
      {
        name: '@private/sdk',
        current: '^1.0.0',
        type: 'dependencies',
        packageJsonPath: '/repo/apps/web/package.json',
      },
      {
        name: 'react',
        current: '^1.0.0',
        type: 'dependencies',
        packageJsonPath: '/repo/pnpm-workspace.yaml',
        catalog: 'default',
      },
    ])
  })

  it('does not call a project up to date when lookups failed', () => {
    const output = renderPlainReport([], new Map(), [failedAt('a', '/repo/package.json')])

    expect(output).toBe('No updates found, but 1 package(s) could not be checked.')
  })

  it('keeps the cooldown recap under the failed-lookup headline', () => {
    const heldPkg = makePackageInfo({
      name: 'held-only',
      isOutdated: false,
      heldByCooldown: {
        version: '2.1.0',
        publishedAt: '2024-06-01T00:00:00.000Z',
        ageMinutes: 30,
        eligibleInMinutes: 60,
        count: 1,
      },
    })

    const output = renderPlainReport([], new Map(), [failedAt('a', '/repo/package.json'), heldPkg])

    expect(output.split('\n')[0]).toBe('No updates found, but 1 package(s) could not be checked.')
    expect(output).toContain('Held by release-age cooldown (1):')
  })
})

describe('failed audit reporting', () => {
  const axios = makePackageInfo({ name: 'axios' })
  const scoped = makePackageInfo({ name: '@acme/client' })
  // The same package declared in a second workspace: a second entry, one package.
  const axiosElsewhere = makePackageInfo({
    name: 'axios',
    packageJsonPath: '/repo/apps/web/package.json',
  })

  it('reports nothing unaudited by default', () => {
    const report = buildHeadlessReport([axios], [axios], new Map())

    expect(report.summary).toMatchObject({ vulnerable: 0, auditFailed: 0 })
    expect(report.outdated[0]).not.toHaveProperty('auditFailed')
  })

  /** A registry that did not answer about the declared versions of `packages`. */
  const failure = (...packages: PackageInfo[]) => ({
    registry: 'https://npm.acme.example',
    packages: packages.map(({ name, currentVersion: version }) => ({ name, version })),
    message: 'offline',
  })

  it('flags only the unaudited entries and keeps the count of the audited ones', () => {
    const vulns = new Map([[axios, vulnerability()]])

    const report = buildHeadlessReport([axios, scoped], [axios, scoped], vulns, {
      auditFailures: [failure(scoped)],
    })

    expect(report.summary).toMatchObject({ vulnerable: 1, auditFailed: 1 })
    expect(report.outdated[0]).not.toHaveProperty('auditFailed')
    expect(report.outdated[0]).toHaveProperty('vulnerability')
    expect(report.outdated[1]).toMatchObject({ name: '@acme/client', auditFailed: true })
    expect(report.unaudited).toEqual([
      { registry: 'https://npm.acme.example', reason: 'offline', packages: ['@acme/client'] },
    ])
  })

  it('reports vulnerable as null when no package was audited', () => {
    const report = buildHeadlessReport([axios, scoped], [axios], new Map(), {
      auditFailures: [failure(axios), failure(scoped)],
    })

    expect(report.summary).toMatchObject({ vulnerable: null, heldFixes: null, auditFailed: 2 })
  })

  it('counts unique package names, not per-workspace entries', () => {
    const report = buildHeadlessReport(
      [axios, axiosElsewhere, scoped],
      [axios, axiosElsewhere, scoped],
      new Map(),
      { auditFailures: [failure(axios, axiosElsewhere)] }
    )

    expect(report.summary).toMatchObject({ vulnerable: 0, auditFailed: 1 })
    expect(report.outdated.map((entry) => entry.auditFailed)).toEqual([true, true, undefined])
    expect(report.unaudited[0].packages).toEqual(['axios'])
  })

  it('names the packages that were not checked in the order of every other list', () => {
    const packages = ['chalk', 'JSONStream', '@acme/client'].map((name) =>
      makePackageInfo({ name })
    )

    const report = buildHeadlessReport(packages, packages, new Map(), {
      auditFailures: [failure(...packages)],
    })

    expect(report.unaudited[0].packages).toEqual(['@acme/client', 'chalk', 'JSONStream'])
  })

  it('counts nothing as vulnerable where there is nothing', () => {
    expect(buildHeadlessReport([], [], new Map()).summary).toMatchObject({
      vulnerable: 0,
      auditFailed: 0,
    })
  })

  it('says it in the plain report', () => {
    const fresh = makePackageInfo({ name: 'fresh', isOutdated: false })
    const text = renderPlainReport([], new Map(), [fresh], { auditFailures: [failure(fresh)] })
    expect(text).toContain('1 package(s) were not checked for known vulnerabilities.')
  })
})

describe('known vulnerabilities without an update', () => {
  const upToDate = (overrides?: Partial<PackageInfo>) =>
    makePackageInfo({
      latestVersion: '1.0.0',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      ...overrides,
    })
  const reported = (pkg: PackageInfo, found: Partial<HeadlessVulnerability> = {}) => {
    const vulnerabilities = new Map([[pkg, vulnerability(found)]])
    const report = buildHeadlessReport([pkg], [], vulnerabilities)
    const text = renderPlainReport([], vulnerabilities, [pkg])
    const [entry] = report.vulnerableWithoutUpdate
    return { reason: entry.reason, entry, line: text.split('\n').at(-1), text, report }
  }

  it('lists them apart from the updates, and counts them', () => {
    const outdated = makePackageInfo({ name: 'stale' })
    const pkg = upToDate({ catalog: 'default' })
    const report = buildHeadlessReport(
      [outdated, pkg, upToDate({ name: 'fresh' })],
      [outdated],
      new Map([
        [outdated, vulnerability()],
        [pkg, vulnerability()],
      ])
    )
    expect(report.summary).toMatchObject({ outdated: 1, vulnerable: 2 })
    expect(report.outdated).toHaveLength(1)
    expect(report.vulnerableWithoutUpdate).toEqual([
      {
        name: 'test-pkg',
        current: '^1.0.0',
        type: 'dependencies',
        packageJsonPath: '/repo/package.json',
        catalog: 'default',
        latest: '1.0.0',
        reason: 'noFix',
        vulnerability: vulnerability(),
      },
    ])
  })

  it('says what keeps the fix away', () => {
    expect(reported(upToDate())).toMatchObject({
      reason: 'noFix',
      line: '  test-pkg  ^1.0.0  [vuln: 2 high → no newer version]',
    })
    const major = upToDate({ latestVersion: '2.0.0', majorIgnored: true })
    expect(reported(major, { fixedByLatest: true })).toMatchObject({
      reason: 'ignoreMajor',
      line: '  test-pkg  ^1.0.0  [vuln: 2 high → fixed by 2.0.0, which ignoreMajor holds back]',
    })
    expect(reported(major)).toMatchObject({
      reason: 'noFix',
      line: '  test-pkg  ^1.0.0  [vuln: 2 high → not fixed by 2.0.0]',
    })
    expect(reported(upToDate(), { fixUnknown: true })).toMatchObject({
      reason: 'notChecked',
      line: '  test-pkg  ^1.0.0  [vuln: 2 high → not checked whether an upgrade fixes it]',
    })
  })

  describe('when ignoreMajor and the cooldown both hold back newer versions', () => {
    const heldAt = (version: string) => ({
      ...{ version, publishedAt: '2026-08-09T11:00:00Z' },
      ...{ ageMinutes: 60, eligibleInMinutes: 60 },
    })
    const heldMajors = [heldAt('2.0.0'), heldAt('3.0.0')]
    const ignoredFix = { ...heldAt('2.0.0'), clears: 2 }
    const by = '2.0.0, which ignoreMajor and the cooldown hold back'

    it('names the one with the fix, and both reasons', () => {
      expect(reported(upToDate({ heldMajors }), { ignoredFix })).toMatchObject({
        reason: 'ignoreMajorAndCooldown',
        line: `  test-pkg  ^1.0.0  [vuln: 2 high → fixed by ${by}]`,
        // Waiting is not enough, so it is not one of those that a team only has to wait for.
        report: { summary: { heldFixes: 0 } },
      })
      const some = { ...ignoredFix, clears: 1, adds: 3 }
      expect(reported(upToDate({ heldMajors }), { ignoredFix: some }).line).toBe(
        `  test-pkg  ^1.0.0  [vuln: 2 high → ${by}, fixes 1, has 3 of its own]`
      )
    })

    it('does not say that there is no newer version when none has the fix', () => {
      expect(reported(upToDate({ heldMajors }))).toMatchObject({
        reason: 'noFix',
        line: '  test-pkg  ^1.0.0  [vuln: 2 high → not fixed by any newer version]',
      })
      expect(reported(upToDate({ heldMajors: [] })).line).toContain('no newer version]')
    })

    it('says it in the recap about the version that only the cooldown holds back', () => {
      const pkg = upToDate({ heldMajors, heldByCooldown: { ...heldAt('1.0.1'), count: 1 } })
      expect(reported(pkg, { ignoredFix }).line).toBe(
        `  test-pkg  1.0.1  published 1h ago, 1h left  [vuln: 2 high → fixed by ${by}]`
      )
    })

    it('says it next to an update that does not fix it', () => {
      const line = (found: Partial<HeadlessVulnerability>) => {
        const pkg = makePackageInfo({ heldMajors })
        return renderPlainReport([pkg], new Map([[pkg, vulnerability(found)]]), [pkg]).split(
          '\n'
        )[0]
      }
      expect(line({ ignoredFix })).toContain(`[vuln: 2 high → fixed by ${by}]`)
      const heldFix = { ...heldAt('1.0.1'), takeEarly: 'exempt it', clears: 1 }
      expect(line({ ignoredFix, heldFix })).toContain(
        `[vuln: 2 high → fixed by ${by}, 1.0.1 fixes 1, held by the cooldown]`
      )
    })
  })

  it('does not call the project up to date', () => {
    expect(reported(upToDate()).text).toBe(
      [
        'No updates found.',
        '',
        '1 package(s) have a known vulnerability that no upgrade on offer fixes:',
        '  test-pkg  ^1.0.0  [vuln: 2 high → no newer version]',
      ].join('\n')
    )
  })

  it('has one line per package and range in the plain report', () => {
    const all = [
      upToDate(),
      upToDate({ packageJsonPath: '/repo/b/package.json' }),
      upToDate({ currentVersion: '~1.0.0' }),
    ]
    const text = renderPlainReport([], new Map(all.map((pkg) => [pkg, vulnerability()])), all)
    expect(text.split('\n').slice(2)).toEqual([
      '1 package(s) have a known vulnerability that no upgrade on offer fixes:',
      '  test-pkg  ^1.0.0  [vuln: 2 high → no newer version]',
      '  test-pkg  ~1.0.0  [vuln: 2 high → no newer version]',
    ])
  })

  it('leaves it to the cooldown recap when the held version is no fix, or nobody knows', () => {
    const hold = { version: '1.0.1', publishedAt: '', ageMinutes: 60, eligibleInMinutes: 60 }
    const pkg = upToDate({ heldByCooldown: { ...hold, count: 1 } })
    expect(reported(pkg).text).toBe(
      [
        'No updates found.',
        '',
        'Held by release-age cooldown (1):',
        '  test-pkg  1.0.1  published 1h ago, 1h left  [vuln: 2 high → not fixed by 1.0.1]',
      ].join('\n')
    )
    expect(reported(pkg, { fixUnknown: true }).line).toContain(
      '[vuln: 2 high → not checked whether 1.0.1 fixes it]'
    )
    const heldFix = { ...hold, takeEarly: 'exempt it', clears: 2 }
    expect(reported(pkg, { heldFix }).reason).toBe('heldByCooldown')
  })
})

describe('newer versions that are not offered', () => {
  const above = { version: '3.0.0', reason: 'aboveLatestTag' as const, latestTag: '1.0.0' }
  const gone = { version: '1.4.0', reason: 'deprecated' as const, deprecated: 'broken' }
  const beta = { version: '1.0.0-beta.1', reason: 'prerelease' as const }
  const upToDate = (overrides?: Partial<PackageInfo>) =>
    makePackageInfo({
      latestVersion: '1.0.0',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      ...overrides,
    })
  const place = {
    name: 'test-pkg',
    current: '^1.0.0',
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
  }

  it('are listed for every package, outdated or not, and on the outdated ones as well', () => {
    const outdated = makePackageInfo({ catalog: 'default', notOffered: [gone] })
    const all = [outdated, upToDate({ notOffered: [above] }), upToDate()]
    const report = buildHeadlessReport(all, [outdated], new Map())
    expect(report.notOffered).toEqual([
      { ...place, catalog: 'default', ...gone },
      { ...place, ...above },
    ])
    expect(report.outdated[0].notOffered).toEqual([gone])
    expect(buildHeadlessReport([upToDate()], [upToDate()], new Map())).toMatchObject({
      notOffered: [],
      outdated: [expect.not.objectContaining({ notOffered: expect.anything() })],
    })
  })

  it('are named in the plain report, which does not say "up to date" then', () => {
    const text = renderPlainReport([], new Map(), [upToDate({ notOffered: [above, beta] })])
    expect(text).toBe(
      [
        'No updates found.',
        '',
        'Not offered (2):',
        "  test-pkg  3.0.0  above the registry's latest tag (1.0.0)",
        '  test-pkg  1.0.0-beta.1  a prerelease',
      ].join('\n')
    )
  })

  it('are the reason why a vulnerability stays, when one has the fix', () => {
    const isStable = ({ version }: NotOffered) => !version.includes('-')
    const reported = (notOffered: NotOffered[], fix?: object) => {
      const pkg = upToDate({ notOffered, newerVersions: () => notOffered.filter(isStable) })
      const found = vulnerability(
        fix ? { notOfferedFix: { ...above, clears: 2, ...fix } } : undefined
      )
      const vulnerabilities = new Map([[pkg, found]])
      const [entry] = buildHeadlessReport([pkg], [], vulnerabilities).vulnerableWithoutUpdate
      const line = renderPlainReport([], vulnerabilities, [pkg]).split('\n')[3]
      return { reason: entry.reason, notOffered: entry.notOffered, line }
    }
    expect(reported([above], {})).toEqual({
      reason: 'notOffered',
      notOffered: [above],
      line: "  test-pkg  ^1.0.0  [vuln: 2 high → fixed by 3.0.0, which is above the registry's latest tag (1.0.0)]",
    })
    expect(reported([above])).toMatchObject({
      reason: 'noFix',
      line: '  test-pkg  ^1.0.0  [vuln: 2 high → not fixed by any newer version]',
    })
    // npm says nothing about prereleases, so neither does the report.
    expect(reported([beta])).toMatchObject({
      reason: 'noFix',
      line: '  test-pkg  ^1.0.0  [vuln: 2 high → no newer version on offer]',
    })
  })

  it('come after a fix that only has to wait', () => {
    const pkg = upToDate({ notOffered: [above] })
    const wait = { publishedAt: '', ageMinutes: 60, eligibleInMinutes: 60 }
    const heldFix = { version: '1.0.1', ...wait, takeEarly: 'exempt it', clears: 1 }
    const notOfferedFix = { ...above, clears: 2 }
    const found = new Map([[pkg, vulnerability({ heldFix, notOfferedFix })]])
    const report = buildHeadlessReport([pkg], [], found)
    expect(report.vulnerableWithoutUpdate[0].reason).toBe('heldByCooldown')
    // A run without a report has both in the notice about the cooldown.
    expect(unofferedFixLines(found)).toEqual([])
    expect(unofferedFixLines(new Map([[pkg, vulnerability({ notOfferedFix })]]))).toEqual([
      '1 package(s) have a known vulnerability that no upgrade on offer fixes:',
      "  test-pkg  ^1.0.0  [vuln: 2 high → fixed by 3.0.0, which is above the registry's latest tag (1.0.0)]",
    ])
  })

  it('are named next to an update that does not fix it', () => {
    const pkg = makePackageInfo({ notOffered: [gone] })
    const found = vulnerability({ notOfferedFix: { ...gone, clears: 2 } })
    const [line] = renderPlainReport([pkg], new Map([[pkg, found]]), [pkg]).split('\n')
    expect(line).toContain('[vuln: 2 high → fixed by 1.4.0, which is deprecated]')
  })
})

describe('packages the config ignores', () => {
  const fresh = makePackageInfo({ name: 'fresh', isOutdated: false })

  it('are named', () => {
    const report = buildHeadlessReport([fresh], [], new Map(), { ignored: ['a', 'b'] })
    expect(report.ignored).toEqual(['a', 'b'])
    expect(buildHeadlessReport([fresh], [], new Map()).ignored).toEqual([])
  })

  it('are named in the plain report, up to five of them', () => {
    const recap = (...ignored: string[]) =>
      renderPlainReport([], new Map(), [fresh], { ignored }).split('\n').at(-1)
    expect(recap('a')).toBe('1 package(s) were not checked, because the config ignores them: a.')
    expect(recap('a', 'b', 'c', 'd', 'e', 'f', 'g')).toBe(
      '7 package(s) were not checked, because the config ignores them: a, b, c, d, e (+2 more).'
    )
  })
})

describe('what is known of the other versions', () => {
  it('is on the entries that were looked into, by version', () => {
    const pkg = makePackageInfo({ rangeVersion: '1.2.0', hasRangeUpdate: true, applied: '^1.2.0' })
    const other = makePackageInfo({ name: 'other' })
    const known = new KnownAdvisories([{ name: 'test-pkg', version: '1.1.0' }])
    const report = buildHeadlessReport([pkg, other], [pkg, other], new Map(), {
      known,
      installed: new Map([[pkg, '1.1.0']]),
    })
    // Asked and clean; the targets, which nobody was asked about, are missing.
    expect(report.outdated[0]).toMatchObject({
      installed: '1.1.0',
      advisoriesByVersion: { '1.1.0': [] },
    })
    expect(report.outdated[0].advisoriesByVersion).not.toHaveProperty('1.2.0')
    expect(report.outdated[1]).not.toHaveProperty('installed')
    expect(report.outdated[1]).not.toHaveProperty('advisoriesByVersion')
  })

  it('has the versions of a vulnerable package that are not on offer, prereleases aside', () => {
    const above = { version: '3.0.0', reason: 'aboveLatestTag' as const, latestTag: '1.0.0' }
    const pkg = makePackageInfo({
      latestVersion: '1.0.0',
      rangeVersion: '^1.0.0',
      notOffered: [{ version: '3.0.0-rc.1', reason: 'prerelease' }, above],
      newerVersions: () => [
        { version: '2.0.0', reason: 'notNewest' },
        above,
        { ...above, version: '4.0.0' },
      ],
    })
    // The prerelease was asked about because another package.json declares it. npm knows of nothing
    // that affects one, which is no answer.
    const versions = ['2.0.0', '3.0.0-rc.1', '3.0.0', '4.0.0']
    const known = new KnownAdvisories(versions.map((version) => ({ name: 'test-pkg', version })))
    const asked = (found: HeadlessVulnerability | undefined) => {
      const report = buildHeadlessReport([pkg], [pkg], new Map(found ? [[pkg, found]] : []), {
        known,
        installed: new Map([[pkg, undefined]]),
      })
      return Object.keys(report.outdated[0].advisoriesByVersion ?? {})
    }
    expect(asked(vulnerability())).toEqual(['3.0.0', '4.0.0'])
    const notOfferedFix = { version: '2.0.0', reason: 'notNewest' as const, clears: 2 }
    expect(asked(vulnerability({ notOfferedFix }))).toEqual(['2.0.0', '3.0.0', '4.0.0'])
    expect(asked(undefined)).toEqual([])
  })

  it('is left out without an audit, but not what is installed', () => {
    const pkg = makePackageInfo()
    const absent = makePackageInfo({ name: 'absent' })
    const installed = new Map([
      [pkg, '1.1.0'],
      [absent, undefined],
    ])
    const { outdated } = buildHeadlessReport([pkg, absent], [pkg, absent], null, { installed })
    expect(outdated[0].installed).toBe('1.1.0')
    expect(outdated[0]).not.toHaveProperty('advisoriesByVersion')
    expect(outdated[1]).not.toHaveProperty('installed')
  })
})

describe('what --apply wrote', () => {
  it('names the new specifier on each entry written, and counts them', () => {
    const written = makePackageInfo({ applied: '^1.1.0' })
    const left = makePackageInfo({ name: 'left-alone' })

    const report = buildHeadlessReport([written, left], [written, left], new Map())

    expect(report.summary.applied).toBe(1)
    expect(report.outdated[0].applied).toBe('^1.1.0')
    expect(report.outdated[1]).not.toHaveProperty('applied')
  })
})

describe('manifests that could not be read', () => {
  it('lists each one with its reason', () => {
    const unreadable = [
      { packageJsonPath: '/repo/a/package.json', reason: 'expected a JSON object' },
    ]

    const report = buildHeadlessReport([], [], new Map(), { unreadable })

    expect(report.summary.unreadable).toBe(1)
    expect(report.unreadable).toEqual(unreadable)
  })

  it('is an empty list when every manifest was read', () => {
    expect(buildHeadlessReport([], [], new Map()).unreadable).toEqual([])
  })
})
