import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  scanResult: vi.fn(),
  getCooldownDiagnostics: vi.fn(() => null),
  getUnreadableManifests: vi.fn(() => []),
  getUnreadableFolders: vi.fn(() => []),
  getSkippedDependencies: vi.fn(() => []),
  getIgnoredPackages: vi.fn(() => ['left-out']),
  streamOutdatedPackages: vi.fn(),
  getOutdatedPackagesOnly: vi.fn(),
  hasPackageJson: vi.fn(),
  fetchVulnerabilities: vi.fn(),
  upgradePackages: vi.fn(async (choices: unknown[]) => choices),
  installPlaces: {
    reachOf: vi.fn((directory: string) => ({ directory, root: directory })),
    whyNotInstalled: vi.fn((dir: string) =>
      dir.startsWith('/repo/templates') ? 'neverInstalled' : undefined
    ),
  },
  upgraderCtor: vi.fn(),
  verifiedCtor: vi.fn(),
  verifiedRun: vi.fn(),
  fetchHistories: vi.fn(async (paths: { name: string }[]) => paths.map(({ name }) => ({ name }))),
}))

vi.mock('../../../../src/features/changelog', () => ({
  ReleaseHistoryService: class {
    fetchHistories = mocks.fetchHistories
  },
}))

vi.mock('../../../../src/features/upgrade/verified-upgrade', () => ({
  VerifiedUpgrade: class {
    constructor(...args: unknown[]) {
      mocks.verifiedCtor(...args)
    }
    run = mocks.verifiedRun
  },
}))

vi.mock('../../../../src/features/upgrade/package-detector', () => ({
  PackageDetector: class {
    streamOutdatedPackages = mocks.streamOutdatedPackages
    getOutdatedPackagesOnly = mocks.getOutdatedPackagesOnly
    hasPackageJson = mocks.hasPackageJson
    getCooldownDiagnostics = mocks.getCooldownDiagnostics
    getUnreadableManifests = mocks.getUnreadableManifests
    getUnreadableFolders = mocks.getUnreadableFolders
    getSkippedDependencies = mocks.getSkippedDependencies
    getIgnoredPackages = mocks.getIgnoredPackages
    installPlaces = mocks.installPlaces
  },
}))

vi.mock('../../../../src/features/upgrade/upgrader', () => ({
  PackageUpgrader: class {
    constructor(...args: unknown[]) {
      mocks.upgraderCtor(...args)
    }
    upgradePackages = mocks.upgradePackages
  },
}))

vi.mock('../../../../src/shared/package-manager', () => ({
  PackageManagerDetector: {
    resolve: vi.fn((options?: { packageManager?: string }) => {
      const name = options?.packageManager ?? 'npm'
      return { name, displayName: name }
    }),
  },
}))

// The registry config of this machine has no say: with no registry, nothing is remembered.
vi.mock('../../../../src/shared/registry/registry-config', async (original) => ({
  ...(await original<typeof import('../../../../src/shared/registry/registry-config')>()),
  registryTargetFor: () => null,
}))

vi.mock('../../../../src/features/audit/vulnerability-checker', () => ({
  fetchVulnerabilities: mocks.fetchVulnerabilities,
}))

import { HeadlessRunner } from '../../../../src/features/headless'
import { getVisualLength, stripAnsi } from '../../../../src/shared/terminal'
import type {
  PackageLoadProgress,
  StreamOutdatedPackagesCallback,
} from '../../../../src/shared/types'

const OUTDATED = {
  name: 'axios',
  currentVersion: '^0.27.0',
  rangeVersion: '0.27.2',
  latestVersion: '1.16.1',
  allVersions: ['1.16.1', '1.0.0', '0.27.2', '0.27.1', '0.27.0'],
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: true,
  hasRangeUpdate: true,
  hasMajorUpdate: true,
}

// The in-range bump crosses a minor boundary (no newer patch in 2.0.x). `--target patch` must
// skip this package; `--target minor` takes it.
const MINOR_ONLY = {
  name: 'lodash-ish',
  currentVersion: '~2.0.0',
  rangeVersion: '2.3.0',
  latestVersion: '2.3.0',
  allVersions: ['2.3.0', '2.1.0', '2.0.0'],
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: true,
  hasRangeUpdate: true,
  hasMajorUpdate: false,
}

const UP_TO_DATE = {
  name: 'left-pad',
  currentVersion: '^1.3.0',
  rangeVersion: '1.3.0',
  latestVersion: '1.3.0',
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: false,
  hasRangeUpdate: false,
  hasMajorUpdate: false,
}

// A prerelease install with a newer same-tuple prerelease available. The
// detector produced the candidate pool (stable + same-tuple prereleases) and
// an effective latest on the prerelease channel.
const PRERELEASE = {
  name: 'vuetify-nuxt-module',
  currentVersion: '^1.0.0-beta.2',
  rangeVersion: '1.0.0-rc.3',
  latestVersion: '1.0.0-rc.3',
  allVersions: ['1.0.0-rc.3', '1.0.0-rc.1', '1.0.0-beta.2', '0.19.5'],
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: true,
  hasRangeUpdate: true,
  hasMajorUpdate: false,
}

// Only a major bump is available — no in-range update. `--target minor` must skip this entirely.
const MAJOR_ONLY = {
  name: 'chalk',
  currentVersion: '^4.1.2',
  rangeVersion: '4.1.2',
  latestVersion: '5.6.2',
  type: 'devDependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: true,
  hasRangeUpdate: false,
  hasMajorUpdate: true,
}

// A library declaring the same package twice: a runtime dependency, and the peer range it
// advertises to its host. Bumping the peer floor would silently drop support for every older
// host version, so `--apply` must write the dependency and leave the peer range alone.
const LODASH_DEP = {
  name: 'lodash',
  currentVersion: '^4.0.0',
  rangeVersion: '4.18.1',
  latestVersion: '5.0.0',
  allVersions: ['5.0.0', '4.18.1', '4.0.1', '4.0.0'],
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  isOutdated: true,
  hasRangeUpdate: true,
  hasMajorUpdate: true,
}

const LODASH_PEER = { ...LODASH_DEP, type: 'peerDependencies' }

describe('HeadlessRunner.run', () => {
  const originalExitCode = process.exitCode

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.hasPackageJson.mockReturnValue(true)
    mocks.getOutdatedPackagesOnly.mockImplementation((pkgs: any[]) =>
      pkgs.filter((p) => p.isOutdated)
    )
    mocks.scanResult.mockResolvedValue([OUTDATED, UP_TO_DATE])
    // The streaming form the runner uses: an `initial` event carrying every
    // declared dependency's specifier, then `complete` with the resolved set.
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: (e: unknown) => void) => {
      const packages = await mocks.scanResult()
      onEvent({
        type: 'initial',
        payload: {
          currentVersions: new Map(packages.map((p: any) => [p.name, p.currentVersion])),
          declaredVersions: packages.map((p: any) => ({ name: p.name, version: p.currentVersion })),
          progress: {},
        },
      })
      onEvent({ type: 'complete', payload: { packages, progress: {} } })
      return packages
    })
    mocks.fetchVulnerabilities.mockResolvedValue(new Map())
  })

  afterEach(() => {
    process.exitCode = originalExitCode
  })

  it('--json prints one valid JSON document with schemaVersion and summary', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(logSpy).toHaveBeenCalledTimes(1)
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.schemaVersion).toBe(2)
    expect(report.summary).toEqual({
      total: 2,
      outdated: 1,
      major: 1,
      vulnerable: 0,
      heldFixes: 0,
      heldByCooldown: 0,
      failed: 0,
      auditFailed: 0,
      unreadable: 0,
      unreadableFolders: 0,
      skipped: 0,
      applied: 0,
    })
    expect(report.outdated).toHaveLength(1)
    expect(report.outdated[0].name).toBe('axios')
    expect('vulnerability' in report.outdated[0]).toBe(false)
    expect(report.ignored).toEqual(['left-out'])

    logSpy.mockRestore()
  })

  it.each([true, false])('renders ordered scan status only on a TTY (%s)', async (isTTY) => {
    vi.stubEnv('CI', '')
    const tty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY')
    const columns = Object.getOwnPropertyDescriptor(process.stderr, 'columns')
    Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: isTTY })
    Object.defineProperty(process.stderr, 'columns', { configurable: true, value: 60 })
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.streamOutdatedPackages.mockImplementation(
      async (onEvent: StreamOutdatedPackagesCallback) => {
        const status = (
          phase: PackageLoadProgress['phase'],
          detail: Partial<PackageLoadProgress> = {}
        ) =>
          onEvent({
            type: 'status',
            payload: {
              progress: {
                phase,
                resolved: 0,
                failed: 0,
                total: 0,
                isLoading: phase !== 'done',
                ...detail,
              },
            },
          })
        status('discovering')
        status('discovering', { scanningDir: '/repo/packages/api', packageJsonFiles: 1 })
        status('collecting', { packageJsonFiles: 1 })
        status('collecting', { packageJsonFiles: 2 })
        status('resolving')
        status('discovering', { scanningDir: `/repo/${'日本語/'.repeat(30)}`, packageJsonFiles: 3 })
        status('done')
        onEvent({ type: 'warning', payload: { message: 'Skipped directory' } })
        onEvent({
          type: 'complete',
          payload: {
            packages: [],
            progress: {
              phase: 'done',
              resolved: 0,
              failed: 0,
              total: 0,
              isLoading: false,
            },
          },
        })
        return []
      }
    )
    try {
      await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })
      expect(warn).toHaveBeenCalledWith('Skipped directory')
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).schemaVersion).toBe(2)
      const messages = write.mock.calls.map(([chunk]) => String(chunk).split('\r').at(-1)!)
      if (isTTY) {
        expect(messages.slice(0, 7)).toEqual([
          'Scanning repository for package.json files…',
          'Scanning /repo/packages/api (found 1)',
          'Found 1 package.json file',
          'Reading dependencies…',
          'Found 2 package.json files',
          'Reading dependencies…',
          'Identifying unique packages…',
        ])
        expect(messages.every((message) => getVisualLength(message) <= 60)).toBe(true)
        expect(messages.at(-1)).toBe('')
        // The warning starts on a cleared line, not after the progress text.
        const warnedAt = warn.mock.invocationCallOrder[0]
        const writesBeforeWarning = write.mock.invocationCallOrder.filter((at) => at < warnedAt)
        expect(messages[writesBeforeWarning.length - 1]).toBe('')
      } else {
        expect(write).not.toHaveBeenCalled()
      }
    } finally {
      if (tty) Object.defineProperty(process.stderr, 'isTTY', tty)
      else delete process.stderr.isTTY
      if (columns) Object.defineProperty(process.stderr, 'columns', columns)
      else delete process.stderr.columns
      write.mockRestore()
      log.mockRestore()
      warn.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('--json cross-references advisories against the upgrade targets', async () => {
    // Advisory A (<1.0.0): latest (1.16.1) escapes it, the in-range bump (0.27.2) does not.
    mocks.fetchVulnerabilities.mockResolvedValue(
      new Map([
        [
          'axios',
          {
            packageName: 'axios',
            highestSeverity: 'high',
            vulnerabilities: [
              {
                id: 1,
                title: 'SSRF',
                severity: 'high',
                url: 'https://github.com/advisories/GHSA-a',
                vulnerable_versions: '<1.0.0',
              },
            ],
          },
        ],
      ])
    )
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    // The audit checks the currently-installed specifier of every declared
    // dependency (it starts before the registry says which are outdated). A failure
    // must be told apart from a clean audit, so it listens for failed registries.
    expect(mocks.fetchVulnerabilities).toHaveBeenNthCalledWith(
      1,
      new Map([
        ['axios', '^0.27.0'],
        ['left-pad', '^1.3.0'],
      ]),
      { onFailure: expect.any(Function) }
    )
    // Then about what the vulnerable one can be upgraded to, with the version that is known to be
    // vulnerable in between: its advisory has to come back.
    expect(mocks.fetchVulnerabilities).toHaveBeenNthCalledWith(
      2,
      new Map([['axios', ['0.27.2', '1.16.1', '0.27.0', '0.27.2']]]),
      {
        expected: new Map([['axios', new Set([1])]]),
        onFailure: expect.any(Function),
        requests: expect.any(Map),
      }
    )
    expect(mocks.fetchVulnerabilities).toHaveBeenCalledTimes(2)

    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.summary.vulnerable).toBe(1)
    expect(report.outdated[0].vulnerability).toMatchObject({
      count: 1,
      highestSeverity: 'high',
      fixedByRange: false,
      fixedByLatest: true,
      advisories: [
        { id: 1, vulnerableVersions: '<1.0.0', fixedByRange: false, fixedByLatest: true },
      ],
    })

    logSpy.mockRestore()
  })

  it('with audit off sends no advisory request and reports vulnerabilities as unknown', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo', audit: false }).run({ json: true })

    expect(mocks.fetchVulnerabilities).not.toHaveBeenCalled()
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    // null, not 0: nothing was checked, and 0 would read as "no known advisories".
    expect(report.summary.vulnerable).toBeNull()
    expect(report.outdated.map((p: any) => p.name)).toEqual(['axios'])
    // Skipped on request, so not reported as a failed audit.
    expect(errorSpy).not.toHaveBeenCalled()
    expect(report.summary.auditFailed).toBe(0)
    expect(report.outdated[0]).not.toHaveProperty('auditFailed')

    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('with audit off prints the plain report without a vulnerability count', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo', audit: false }).run({})

    expect(mocks.fetchVulnerabilities).not.toHaveBeenCalled()
    expect(String(logSpy.mock.calls[0][0])).toContain('1 package(s) outdated across 1 file(s).')

    logSpy.mockRestore()
  })

  it('starts the advisory request from the initial dependency set, before packages resolve', async () => {
    let auditCallsBeforeComplete = -1
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: (e: unknown) => void) => {
      onEvent({
        type: 'initial',
        payload: {
          currentVersions: new Map([
            ['axios', '^0.27.0'],
            ['left-pad', '^1.3.0'],
          ]),
          declaredVersions: [
            { name: 'axios', version: '^0.27.0' },
            { name: 'left-pad', version: '^1.3.0' },
          ],
          progress: {},
        },
      })
      // Registry still "in flight" here: the bulk audit must already be on its way.
      auditCallsBeforeComplete = mocks.fetchVulnerabilities.mock.calls.length
      onEvent({ type: 'complete', payload: { packages: [OUTDATED, UP_TO_DATE], progress: {} } })
      return [OUTDATED, UP_TO_DATE]
    })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(auditCallsBeforeComplete).toBe(1)
    expect(mocks.fetchVulnerabilities).toHaveBeenCalledTimes(1)
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.outdated.map((p: any) => p.name)).toEqual(['axios'])
    logSpy.mockRestore()
  })

  it('warns on stderr and flags the report when the cooldown could not act', async () => {
    // An inert cooldown must never read as a satisfied one — this is the path CI gates on.
    mocks.getCooldownDiagnostics.mockReturnValue({
      minimumReleaseAge: 10080,
      source: 'pnpm-workspace.yaml',
      publishTimesAvailable: false,
    })
    mocks.scanResult.mockResolvedValue([])
    mocks.getOutdatedPackagesOnly.mockReturnValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.cooldown).toEqual({
      minimumReleaseAge: 10080,
      source: 'pnpm-workspace.yaml',
      publishTimesAvailable: false,
    })
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('Release-age cooldown: 7d, from pnpm-workspace.yaml')
    )
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'the release-age cooldown (10080 minutes, from pnpm-workspace.yaml) had no effect'
      )
    )

    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('stays quiet and omits the cooldown block when no cooldown is configured', async () => {
    mocks.getCooldownDiagnostics.mockReturnValue(null)
    mocks.scanResult.mockResolvedValue([])
    mocks.getOutdatedPackagesOnly.mockReturnValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report).not.toHaveProperty('cooldown')
    expect(errSpy).not.toHaveBeenCalled()

    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('--check sets exit code 1 when updates exist, 0 when up to date', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    process.exitCode = 0
    await new HeadlessRunner({ cwd: '/repo' }).run({ check: true })
    expect(process.exitCode).toBe(1)

    mocks.scanResult.mockResolvedValue([UP_TO_DATE])
    process.exitCode = 0
    await new HeadlessRunner({ cwd: '/repo' }).run({ check: true })
    expect(process.exitCode).toBe(0)

    logSpy.mockRestore()
  })

  /** Make the advisory request fail for the registry that serves `failing(name)`. */
  function failRegistry(
    registry: string | null,
    message: string,
    failing: (name: string) => boolean,
    answer: (name: string) => unknown = () => undefined
  ) {
    mocks.fetchVulnerabilities.mockImplementation(
      async (
        packages: Map<string, string>,
        { onFailure }: { onFailure: (failure: unknown) => void }
      ) => {
        const names = Array.from(packages.keys())
        const failed = names.filter(failing)
        if (failed.length > 0) onFailure({ registry, packages: failed, message })
        return new Map(
          names
            .filter((name) => !failing(name) && answer(name))
            .map((name) => [name, answer(name)] as const)
        )
      }
    )
  }

  const SCOPED_OUTDATED = {
    ...OUTDATED,
    name: '@acme/client',
    currentVersion: '^2.0.0',
    rangeVersion: '2.4.0',
    latestVersion: '3.0.0',
  }

  const axiosAdvisory = {
    packageName: 'axios',
    highestSeverity: 'high',
    vulnerabilities: [
      {
        id: 1,
        title: 'SSRF',
        severity: 'high',
        url: 'https://github.com/advisories/GHSA-a',
        vulnerable_versions: '<1.0.0',
      },
    ],
  }

  it('reports vulnerable as null and flags every entry when no package could be audited', async () => {
    failRegistry('https://registry.npmjs.org', 'no answer within 10 s', () => true)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.exitCode = 0

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true, check: true })

    expect(errSpy).toHaveBeenCalledWith(
      'Warning: vulnerabilities could not be checked at https://registry.npmjs.org — no answer within 10 s. 2 package(s) not audited: axios, left-pad'
    )
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    // 0 would read as "no known advisories" — nothing was checked.
    expect(report.summary.vulnerable).toBeNull()
    expect(report.summary.auditFailed).toBe(2)
    expect(report.unaudited).toEqual([
      {
        registry: 'https://registry.npmjs.org',
        reason: 'no answer within 10 s',
        packages: ['axios', 'left-pad'],
      },
    ])
    expect(report.outdated[0]).toMatchObject({ name: 'axios', auditFailed: true })
    expect(report.outdated[0]).not.toHaveProperty('vulnerability')
    // --check gates on updates; the audit is not what it checks.
    expect(process.exitCode).toBe(1)
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('keeps the advisories of registries that answered when another registry fails', async () => {
    mocks.scanResult.mockResolvedValue([OUTDATED, SCOPED_OUTDATED, UP_TO_DATE])
    failRegistry(
      'https://npm.acme.example/api/npm',
      'API returned HTTP 404',
      (name) => name.startsWith('@acme/'),
      (name) => (name === 'axios' ? axiosAdvisory : undefined)
    )
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(errSpy).toHaveBeenCalledWith(
      'Warning: vulnerabilities could not be checked at https://npm.acme.example/api/npm — API returned HTTP 404. 1 package(s) not audited: @acme/client'
    )
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.summary.vulnerable).toBe(1)
    expect(report.summary.auditFailed).toBe(1)
    const byName = new Map(report.outdated.map((entry: { name: string }) => [entry.name, entry]))
    expect(byName.get('axios')).toMatchObject({ vulnerability: { count: 1 } })
    expect(byName.get('axios')).not.toHaveProperty('auditFailed')
    expect(byName.get('@acme/client')).toMatchObject({ auditFailed: true })
    expect(byName.get('@acme/client')).not.toHaveProperty('vulnerability')
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('says that packages without a usable registry were not checked', async () => {
    mocks.scanResult.mockResolvedValue([OUTDATED, SCOPED_OUTDATED])
    failRegistry(null, 'the npm config names no usable registry for them', (name) =>
      name.startsWith('@acme/')
    )
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(errSpy).toHaveBeenCalledWith(
      'Warning: vulnerabilities could not be checked — the npm config names no usable registry for them. 1 package(s) not audited: @acme/client'
    )
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('names the first five packages a failed registry held and counts the rest', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    mocks.scanResult.mockResolvedValue(names.map((name) => ({ ...OUTDATED, name })))
    failRegistry('https://registry.npmjs.org', 'offline', () => true)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(errSpy).toHaveBeenCalledWith(
      'Warning: vulnerabilities could not be checked at https://registry.npmjs.org — offline. 7 package(s) not audited: a, b, c, d, e (+2 more)'
    )
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.summary.auditFailed).toBe(7)
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('counts a package once however many workspaces declare it, and warns once per registry', async () => {
    mocks.scanResult.mockResolvedValue([
      OUTDATED,
      { ...OUTDATED, packageJsonPath: '/repo/apps/web/package.json' },
      SCOPED_OUTDATED,
    ])
    mocks.fetchVulnerabilities.mockImplementation(
      async (
        packages: Map<string, string>,
        { onFailure }: { onFailure: (failure: unknown) => void }
      ) => {
        for (const name of packages.keys()) {
          const registry = name.startsWith('@acme/') ? 'https://acme' : 'https://npmjs'
          onFailure({ registry, packages: [name], message: 'down' })
        }
        return new Map()
      }
    )
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    const warnings = errSpy.mock.calls.map(([line]) => String(line))
    expect(warnings.filter((line) => line.includes('could not be checked at'))).toEqual([
      'Warning: vulnerabilities could not be checked at https://npmjs — down. 1 package(s) not audited: axios',
      'Warning: vulnerabilities could not be checked at https://acme — down. 1 package(s) not audited: @acme/client',
    ])
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.summary.auditFailed).toBe(2)
    expect(report.summary.vulnerable).toBeNull()
    expect(report.outdated.every((entry: { auditFailed?: boolean }) => entry.auditFailed)).toBe(
      true
    )
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it.each([
    [new Error('boom'), 'boom'],
    ['refused', 'refused'],
  ])('treats an audit that throws as not checked at all', async (failure, reason) => {
    mocks.fetchVulnerabilities.mockRejectedValue(failure)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(errSpy).toHaveBeenCalledWith(
      `Warning: vulnerabilities could not be checked — ${reason}. 2 package(s) not audited: axios, left-pad`
    )
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.summary.vulnerable).toBeNull()
    expect(report.summary.auditFailed).toBe(2)
    expect(report.outdated[0]).toMatchObject({ auditFailed: true })
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('says that nothing was audited when the audit failed and nothing is outdated', async () => {
    mocks.scanResult.mockResolvedValue([UP_TO_DATE])
    failRegistry('https://registry.npmjs.org', 'offline', () => true)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    // Otherwise it would look like a project without known vulnerabilities.
    const report = JSON.parse(logSpy.mock.calls[0][0] as string)
    expect(report.summary).toMatchObject({ outdated: 0, vulnerable: null, auditFailed: 1 })
    expect(errSpy).toHaveBeenCalledWith(
      'Warning: vulnerabilities could not be checked at https://registry.npmjs.org — offline. 1 package(s) not audited: left-pad'
    )
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('warns about a failed registry in the plain report too', async () => {
    failRegistry('https://registry.npmjs.org', 'offline', () => true)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({})

    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('vulnerabilities could not be checked at https://registry.npmjs.org')
    )
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('warns about failed lookups on stderr, naming the first five, without --check', async () => {
    const failedLookup = (name: string) => ({
      ...UP_TO_DATE,
      name,
      rangeVersion: 'unknown',
      latestVersion: 'unknown',
      lookupFailed: true,
    })
    mocks.scanResult.mockResolvedValue([
      OUTDATED,
      ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(failedLookup),
      // A second location of the same package is still one failed lookup.
      { ...failedLookup('a'), packageJsonPath: '/repo/apps/web/package.json' },
    ])
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.exitCode = 0

    await new HeadlessRunner({ cwd: '/repo' }).run({})

    expect(errSpy).toHaveBeenCalledWith(
      'Warning: 7 package(s) could not be checked — the registry lookup failed: a, b, c, d, e (+2 more)'
    )
    expect(process.exitCode).toBe(0)
    logSpy.mockRestore()
    errSpy.mockRestore()
  })

  it('with no flags prints a plain report and leaves the exit code untouched', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    process.exitCode = 0

    await new HeadlessRunner({ cwd: '/repo' }).run({})

    const output = String(logSpy.mock.calls[0][0])
    expect(output).toContain('axios')
    expect(output).toMatch(/outdated across 1 file/)
    expect(process.exitCode).toBe(0)
    logSpy.mockRestore()
  })

  it.each([
    ['nothing is outdated', UP_TO_DATE],
    ['updates also exist', OUTDATED],
  ])('--check exits 2 when a package.json could not be read and %s', async (_when, pkg) => {
    mocks.scanResult.mockResolvedValue([pkg])
    mocks.getUnreadableManifests.mockReturnValue([
      { packageJsonPath: '/repo/packages/a/package.json', reason: 'bad JSON' },
    ] as never)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    process.exitCode = 0

    try {
      await new HeadlessRunner({ cwd: '/repo' }).run({ check: true })
      expect(process.exitCode).toBe(2)
      expect(String(logSpy.mock.calls[0][0])).not.toContain('up to date')

      // Without --check it is a report, not a gate.
      process.exitCode = 0
      await new HeadlessRunner({ cwd: '/repo' }).run({})
      expect(process.exitCode).toBe(0)
    } finally {
      mocks.getUnreadableManifests.mockReturnValue([])
      logSpy.mockRestore()
    }
  })

  it('says on stderr which packages a filtered run checks, keeping --json stdout one document', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const notes = () => errorSpy.mock.calls.map(([line]) => stripAnsi(String(line)))

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })
    expect(notes()).toEqual([])

    await new HeadlessRunner({ cwd: '/repo', onlyPackages: ['axios', '@babel/*'] }).run({
      json: true,
    })
    expect(notes()).toEqual(['Checking only axios, @babel/*'])
    expect(logSpy).toHaveBeenCalledTimes(2)
    for (const [document] of logSpy.mock.calls) expect(() => JSON.parse(document)).not.toThrow()
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('exits 2 on error (no package.json)', async () => {
    mocks.hasPackageJson.mockReturnValue(false)
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/no-pkg' }).run({ json: true })

    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No package.json'))
    exitSpy.mockRestore()
    errorSpy.mockRestore()
  })

  describe('--agent', () => {
    const run = async (options: object, runnerOptions: object = {}) => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await new HeadlessRunner({ cwd: '/repo', ...runnerOptions }).run({ agent: true, ...options })
      const printed = logSpy.mock.calls.map(([line]) => String(line))
      logSpy.mockRestore()
      return printed
    }

    it('prints one report, for the packages and command the run was given', async () => {
      mocks.scanResult.mockResolvedValue([{ ...OUTDATED }])

      const printed = await run({}, { onlyPackages: ['axios'], verify: 'npm test' })

      expect(printed).toHaveLength(1)
      expect(printed[0]).toMatch(/^# inup report\n/)
      expect(printed[0]).toContain('- axios ^0.27.0 → 0.27.2, breaking 1.16.1\n')
      expect(printed[0]).toContain('  - declared in package.json')
      expect(printed[0]).toContain('- `inup axios --apply --agent` writes the compatible updates')
      expect(mocks.upgradePackages).not.toHaveBeenCalled()
    })

    it('keeps stdout for the report while it upgrades', async () => {
      mocks.scanResult.mockResolvedValue([{ ...OUTDATED }])

      const printed = await run({ apply: true }, { global: true })

      expect(mocks.upgraderCtor.mock.calls.at(-1)?.[1]).toMatchObject({
        quiet: true,
        global: true,
      })
      expect(printed).toHaveLength(1)
      expect(printed[0]).toContain('Upgraded 1 package in 1 file and installed.')
      expect(printed[0]).toContain('`inup -g NAMES ')
    })

    it('shows paths from the current directory when none is given', async () => {
      mocks.scanResult.mockResolvedValue([
        { ...OUTDATED, packageJsonPath: `${process.cwd()}/a/package.json` },
      ])
      const printed = await run({}, { cwd: undefined })
      expect(printed[0]).toContain('declared in a/package.json')
    })
  })

  describe('--changelog', () => {
    const run = async (packages: unknown[], changelog = true) => {
      mocks.scanResult.mockResolvedValue(packages)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await new HeadlessRunner({ cwd: '/repo' }).run({ json: true, changelog })
      const report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))
      logSpy.mockRestore()
      return report
    }

    it('reads up on each outdated package once, over everything the upgrade passes', async () => {
      const older = { ...OUTDATED, currentVersion: '~0.26.0', allVersions: ['0.26.1', '0.26.0'] }
      // On the prerelease channel, so its newest version is a newer one.
      const newer = {
        ...OUTDATED,
        currentVersion: '^1.17.0-beta.1',
        latestVersion: '1.17.0-beta.2',
        allVersions: ['1.17.0-beta.2'],
        packageJsonPath: '/repo/b/package.json',
      }

      const report = await run([OUTDATED, UP_TO_DATE, older, newer, MINOR_ONLY, MAJOR_ONLY])

      expect(mocks.fetchHistories).toHaveBeenCalledTimes(1)
      const paths = mocks.fetchHistories.mock.calls[0][0] as any[]
      expect(paths.map(({ name, from, to }) => [name, from, to])).toEqual([
        ['axios', '0.26.0', '1.17.0-beta.2'],
        ['lodash-ish', '2.0.0', '2.3.0'],
        ['chalk', '4.1.2', '5.6.2'],
      ])
      expect(paths[0].versions.sort()).toEqual([
        '0.26.0',
        '0.26.1',
        '0.27.0',
        '0.27.1',
        '0.27.2',
        '1.0.0',
        '1.16.1',
        '1.17.0-beta.2',
      ])
      expect(report.changelogs).toEqual([
        { name: 'axios' },
        { name: 'lodash-ish' },
        { name: 'chalk' },
      ])
    })

    it('stops at the in-range version when the config holds back the major', async () => {
      await run([{ ...OUTDATED, hasMajorUpdate: false, majorIgnored: true }])

      expect(mocks.fetchHistories.mock.calls[0][0]).toMatchObject([
        { from: '0.27.0', to: '0.27.2' },
      ])
    })

    it('asks for nothing and leaves the field out without the flag', async () => {
      expect(await run([OUTDATED], false)).not.toHaveProperty('changelogs')
      expect(mocks.fetchHistories).not.toHaveBeenCalled()
    })
  })

  describe('--apply', () => {
    it('with a verify command, hands the choices to the verified upgrade instead', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED])
      mocks.verifiedRun.mockResolvedValue({
        kept: ['axios'],
        reverted: [],
        installFailed: [],
        written: [],
      })
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo', verify: 'npm test' }).run({
        apply: true,
        json: true,
      })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      expect(mocks.verifiedCtor.mock.calls[0][1]).toEqual({
        command: 'npm test',
        cwd: '/repo',
        quiet: true,
        captureOutput: false,
      })
      expect(mocks.verifiedRun.mock.calls[0][0]).toEqual([
        expect.objectContaining({ name: 'axios', upgradeType: 'range' }),
      ])
      logSpy.mockRestore()
    })

    it('runs the verify command in the current directory when none is given', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED])
      mocks.verifiedRun.mockResolvedValue({
        kept: ['axios'],
        reverted: [],
        installFailed: [],
        written: [],
      })

      await new HeadlessRunner({ verify: 'npm test' }).run({ apply: true })

      expect(mocks.verifiedCtor.mock.calls.at(-1)?.[1]).toEqual({
        command: 'npm test',
        cwd: process.cwd(),
        quiet: false,
        captureOutput: false,
      })
    })

    it('captures what the verify command prints when an agent is reading', async () => {
      await new HeadlessRunner({ verify: 'npm test' }).run({ apply: true, agent: true })

      expect(mocks.verifiedCtor.mock.calls.at(-1)?.[1]).toMatchObject({
        quiet: true,
        captureOutput: true,
      })
    })

    it('marks the upgrades the verify command put back in the JSON report', async () => {
      mocks.scanResult.mockResolvedValue([
        { ...OUTDATED },
        { ...MINOR_ONLY },
        { ...LODASH_DEP },
        { ...LODASH_PEER },
      ])
      mocks.verifiedRun.mockImplementation(async (choices: { name: string }[]) => ({
        kept: ['axios'],
        reverted: ['lodash-ish', 'lodash'],
        installFailed: ['lodash'],
        written: choices.filter(({ name }) => name === 'axios'),
      }))
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo', verify: 'npm test' }).run({
        apply: true,
        json: true,
      })

      const report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))
      const reverted = report.outdated.map((e: any) => [e.name, e.type, e.revertedByVerify])
      // The peer range was never written, so it was never put back either.
      expect(reverted).toEqual([
        ['axios', 'dependencies', undefined],
        ['lodash-ish', 'dependencies', 'npm test'],
        ['lodash', 'dependencies', 'npm test'],
        ['lodash', 'peerDependencies', undefined],
      ])
      expect(report.outdated.map((e: any) => e.installFailed)).toEqual([
        undefined,
        undefined,
        true,
        undefined,
      ])
      // Only what stayed written counts as applied.
      expect(report.outdated.map((e: any) => e.applied)).toEqual([
        '^0.27.2',
        undefined,
        undefined,
        undefined,
      ])
      expect(report.summary.applied).toBe(1)
      logSpy.mockRestore()
    })

    it('says which specifier it wrote for each entry, and nothing for the ones it left', async () => {
      mocks.scanResult.mockResolvedValue([{ ...OUTDATED }, { ...MAJOR_ONLY }, { ...MINOR_ONLY }])
      // The last entry was gone from its file by the time inup wrote it.
      mocks.upgradePackages.mockImplementationOnce(async (choices: unknown[]) => [choices[0]])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, json: true })

      const report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))
      expect(report.outdated.map((e: any) => [e.name, e.applied])).toEqual([
        ['axios', '^0.27.2'],
        ['chalk', undefined],
        ['lodash-ish', undefined],
      ])
      expect(report.summary.applied).toBe(1)
      logSpy.mockRestore()
    })

    it.each([
      ['put back', [], ['axios'], 1],
      ['kept', ['axios'], [], 0],
    ])(
      'target=latest: a major with the fix that verify %s leaves the held fix right',
      async (_, kept, reverted, heldFixes) => {
        const held = {
          version: '0.27.3',
          publishedAt: '2026-09-17T00:00:00.000Z',
          ageMinutes: 30,
          eligibleInMinutes: 60,
        }
        const heldUpgrades = [{ ...held, takeEarly: 'add "axios@0.27.3"' }]
        mocks.scanResult.mockResolvedValue([
          { ...OUTDATED, heldByCooldown: { ...held, count: 1 }, heldUpgrades },
        ])
        const advisory = { id: 1, title: 'SSRF', severity: 'high', url: 'u' }
        const vulnerabilities = [{ ...advisory, vulnerable_versions: '<0.27.3' }]
        mocks.fetchVulnerabilities.mockResolvedValue(
          new Map([['axios', { packageName: 'axios', highestSeverity: 'high', vulnerabilities }]])
        )
        mocks.verifiedRun.mockImplementation(async (choices: { name: string }[]) => ({
          kept,
          reverted,
          installFailed: [],
          written: choices.filter(({ name }) => (kept as string[]).includes(name)),
        }))
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

        const runner = new HeadlessRunner({ cwd: '/repo', verify: 'npm test' })
        await runner.run({ apply: true, json: true, target: 'latest' })

        const report = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))
        expect(report.summary).toMatchObject({ vulnerable: 1, heldFixes })
        logSpy.mockRestore()
      }
    )

    it('target=minor bumps in-range and skips major-only packages', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED, MAJOR_ONLY, UP_TO_DATE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'minor' })

      expect(mocks.upgradePackages).toHaveBeenCalledTimes(1)
      const choices = mocks.upgradePackages.mock.calls[0][0]
      // axios has an in-range bump; chalk is major-only and must be skipped.
      expect(choices).toHaveLength(1)
      expect(choices[0]).toMatchObject({
        name: 'axios',
        upgradeType: 'range',
        targetVersion: '^0.27.2', // range target with the original ^ prefix preserved
        dependencyType: 'dependencies',
        packageJsonPath: '/repo/package.json',
      })
      logSpy.mockRestore()
    })

    it('says so when there was nothing to write, and why', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const printedBy = async (packages: unknown[], options = {}) => {
        logSpy.mockClear()
        mocks.scanResult.mockResolvedValue(packages)
        await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, ...options })
        return logSpy.mock.calls.map(([line]) => String(line)).join('\n')
      }

      expect(await printedBy([UP_TO_DATE])).toMatch(
        /^All dependencies are up to date — no upgrades needed\.\n/
      )
      const majorOnly = await printedBy([MAJOR_ONLY, UP_TO_DATE])
      expect(majorOnly).toContain(MAJOR_ONLY.name)
      expect(majorOnly).toMatch(/\n\nNothing was upgraded:\n {2}outside --target minor: chalk$/)
      expect(await printedBy([MINOR_ONLY], { target: 'patch' })).toContain('outside --target patch')

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      // With --json or --agent, stdout is the report alone.
      expect(JSON.parse(await printedBy([MAJOR_ONLY], { json: true })).outdated).toHaveLength(1)
      const forAgent = await printedBy([MAJOR_ONLY], { agent: true })
      expect(forAgent).toMatch(/^# inup report\n/)
      expect(forAgent).not.toContain('Nothing was upgraded')
      logSpy.mockRestore()
    })

    it('target=patch bumps only within the current major.minor line', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED, MINOR_ONLY, MAJOR_ONLY, UP_TO_DATE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'patch' })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      // axios has newer 0.27.x patches; lodash-ish only has minor bumps and chalk only a major —
      // both must be skipped even though they have in-range updates.
      expect(choices).toHaveLength(1)
      expect(choices[0]).toMatchObject({
        name: 'axios',
        upgradeType: 'range',
        targetVersion: '^0.27.2',
      })
      logSpy.mockRestore()
    })

    it('target=patch passes over a version that is not on offer', async () => {
      const deprecated = { skippedVersions: ['0.27.2'], allVersions: ['0.27.2', '0.27.1'] }
      mocks.scanResult.mockResolvedValue([{ ...OUTDATED, ...deprecated }])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'patch' })

      expect(mocks.upgradePackages.mock.calls[0][0]).toMatchObject([{ targetVersion: '^0.27.1' }])
      logSpy.mockRestore()
    })

    it('exits 2 when the install fails, so CI never goes green on a stale lockfile', async () => {
      mocks.upgradePackages.mockRejectedValueOnce(new Error('Run `npm install` in:\n  /repo'))
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, json: true })

      expect(exitSpy).toHaveBeenCalledWith(2)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Run `npm install` in'))
      expect(logSpy).not.toHaveBeenCalled()
      exitSpy.mockRestore()
      logSpy.mockRestore()
      errorSpy.mockRestore()
    })

    it('target=patch skips packages without version-list data', async () => {
      const { allVersions: _omitted, ...withoutVersions } = OUTDATED
      mocks.scanResult.mockResolvedValue([withoutVersions])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'patch' })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      logSpy.mockRestore()
    })

    it('target=latest skips packages whose latest version is empty', async () => {
      mocks.scanResult.mockResolvedValue([{ ...OUTDATED, latestVersion: '' }])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'latest' })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      logSpy.mockRestore()
    })

    it('target=latest bumps to latest including majors', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED, MAJOR_ONLY, UP_TO_DATE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'latest' })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices).toHaveLength(2)
      const byName = Object.fromEntries(choices.map((c: any) => [c.name, c]))
      expect(byName.axios).toMatchObject({ upgradeType: 'latest', targetVersion: '^1.16.1' })
      expect(byName.chalk).toMatchObject({ upgradeType: 'latest', targetVersion: '^5.6.2' })
      logSpy.mockRestore()
    })

    it('never applies a version the cooldown withheld, at any target', async () => {
      // End of the chain: the gate happens in the detector, so `--apply` can only ever
      // choose from what survived it. This pins that the withheld version has no path
      // back in through latestVersion or the version list.
      const held = {
        ...OUTDATED,
        latestVersion: '1.0.0', // 1.16.1 was withheld; the effective latest is older
        allVersions: ['1.0.0', '0.27.2', '0.27.1', '0.27.0'],
        heldByCooldown: {
          version: '1.16.1',
          publishedAt: '2026-09-17T00:00:00.000Z',
          ageMinutes: 30,
          count: 1,
        },
      }
      mocks.scanResult.mockResolvedValue([held])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      for (const target of ['minor', 'patch', 'latest'] as const) {
        mocks.upgradePackages.mockClear()
        await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target })

        const choices = mocks.upgradePackages.mock.calls[0]?.[0] ?? []
        for (const choice of choices) {
          expect(choice.targetVersion, `target=${target}`).not.toContain('1.16.1')
        }
      }

      logSpy.mockRestore()
    })

    it('--apply --json still reports what the cooldown withheld', async () => {
      // The upgrade happened; the hold is still the thing a reviewer needs to see.
      const held = {
        ...OUTDATED,
        latestVersion: '1.0.0',
        allVersions: ['1.0.0', '0.27.2', '0.27.1', '0.27.0'],
        heldByCooldown: {
          version: '1.16.1',
          publishedAt: '2026-09-17T00:00:00.000Z',
          ageMinutes: 30,
          count: 1,
        },
      }
      mocks.scanResult.mockResolvedValue([held])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, json: true, target: 'latest' })

      const report = JSON.parse(logSpy.mock.calls[0][0] as string)
      expect(report.summary.heldByCooldown).toBe(1)
      expect(report.heldByCooldown).toEqual([
        expect.objectContaining({ name: 'axios', version: '1.16.1', count: 1 }),
      ])
      expect(report.outdated[0].heldByCooldown).toMatchObject({ version: '1.16.1' })
      logSpy.mockRestore()
    })

    describe('with a pnpm patch pinned to the installed version', () => {
      // The detector stamps the pins; axios is patched at exactly the version it is on.
      // A fresh object per test: the runner marks the hold on the package itself.
      let patched: typeof OUTDATED & { patchPins: string[] }
      let errorSpy: ReturnType<typeof vi.spyOn>
      let logSpy: ReturnType<typeof vi.spyOn>

      beforeEach(() => {
        patched = { ...OUTDATED, patchPins: ['0.27.0'] }
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      })

      afterEach(() => {
        errorSpy.mockRestore()
        logSpy.mockRestore()
      })

      it('skips the patched package, upgrades the rest, and reports the hold', async () => {
        // pnpm fails the install on an unused patch, which would take every other bump with it.
        const peer = { ...patched, type: 'peerDependencies' }
        const majorOnly = { ...MAJOR_ONLY, patchPins: ['4.1.2'] }
        mocks.scanResult.mockResolvedValue([patched, peer, MINOR_ONLY, majorOnly])

        await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, json: true })

        const choices = mocks.upgradePackages.mock.calls[0][0]
        expect(choices.map((c: { name: string }) => c.name)).toEqual(['lodash-ish'])
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('1 package(s) were not upgraded')
        )
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('axios (patch axios@0.27.0)'))
        const report = JSON.parse(logSpy.mock.calls[0][0] as string)
        expect(report.outdated.map((e: { heldByPatch?: string }) => e.heldByPatch)).toEqual([
          'axios@0.27.0',
          undefined,
          undefined,
          undefined,
        ])
      })

      it('upgrades a package whose patch still covers the target', async () => {
        mocks.scanResult.mockResolvedValue([{ ...OUTDATED, patchPins: ['^0.27.0'] }])

        await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true })

        expect(mocks.upgradePackages.mock.calls[0][0]).toHaveLength(1)
        expect(errorSpy).not.toHaveBeenCalled()
      })

      it('leaves a report-only run untouched', async () => {
        mocks.scanResult.mockResolvedValue([patched])

        await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

        const report = JSON.parse(logSpy.mock.calls[0][0] as string)
        expect(report.outdated[0]).not.toHaveProperty('heldByPatch')
        expect(errorSpy).not.toHaveBeenCalled()
      })
    })

    it('target=latest holds ignoreMajor packages to their in-range bump', async () => {
      // Detector-level suppression already cleared hasMajorUpdate and set
      // majorIgnored; latest must not resurrect the major via latestVersion.
      const majorIgnored = {
        ...OUTDATED,
        name: '@tiptap/core',
        hasMajorUpdate: false,
        majorIgnored: true,
      }
      mocks.scanResult.mockResolvedValue([majorIgnored])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'latest' })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices).toHaveLength(1)
      expect(choices[0]).toMatchObject({ name: '@tiptap/core', targetVersion: '^0.27.2' })
      logSpy.mockRestore()
    })

    it('target=latest skips ignoreMajor packages without an in-range bump', async () => {
      // Normally the detector already drops these from the outdated set
      // (isOutdated=false); keep them outdated here to pin the defensive
      // branch in resolveTargetVersion itself.
      const suppressedMajorOnly = {
        ...MAJOR_ONLY,
        hasMajorUpdate: false,
        majorIgnored: true,
      }
      const suppressedEmptyRange = {
        ...OUTDATED,
        name: 'no-range-data',
        rangeVersion: '',
        hasMajorUpdate: false,
        majorIgnored: true,
      }
      mocks.scanResult.mockResolvedValue([suppressedMajorOnly, suppressedEmptyRange])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'latest' })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      logSpy.mockRestore()
    })

    it('--save-exact writes bare versions without the range prefix', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo', saveExact: true }).run({
        apply: true,
        target: 'minor',
      })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices[0].targetVersion).toBe('0.27.2')
      logSpy.mockRestore()
    })

    it.each(['minor', 'patch', 'latest'] as const)(
      'target=%s bumps the dependency and never rewrites the peer range',
      async (target) => {
        mocks.scanResult.mockResolvedValue([LODASH_DEP, LODASH_PEER])
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

        await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target })

        const choices = mocks.upgradePackages.mock.calls[0][0]
        expect(choices).toEqual([
          expect.objectContaining({ name: 'lodash', dependencyType: 'dependencies' }),
        ])
        logSpy.mockRestore()
      }
    )

    it('does not call the upgrader when only peer ranges are outdated, but still reports them', async () => {
      mocks.scanResult.mockResolvedValue([LODASH_PEER])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'latest', json: true })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      const report = JSON.parse(logSpy.mock.calls[0][0] as string)
      expect(report.outdated).toEqual([
        expect.objectContaining({ name: 'lodash', type: 'peerDependencies' }),
      ])
      logSpy.mockRestore()
    })

    it('does not call the upgrader when nothing is in-range to apply', async () => {
      mocks.scanResult.mockResolvedValue([MAJOR_ONLY, UP_TO_DATE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'minor' })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      logSpy.mockRestore()
    })

    it('--apply --json emits exactly one JSON document and runs the upgrader in quiet mode', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'minor', json: true })

      // stdout (console.log) carries exactly the JSON document — no progress lines.
      expect(logSpy).toHaveBeenCalledTimes(1)
      const report = JSON.parse(logSpy.mock.calls[0][0] as string)
      expect(report.summary).toMatchObject({ outdated: 1 })

      // The upgrader is constructed with quiet:true so it keeps stdout clean (own logs + install
      // child's stdout go to stderr). This is the contract that protects the --json document.
      expect(mocks.upgraderCtor).toHaveBeenCalledWith(expect.anything(), {
        quiet: true,
        places: mocks.installPlaces,
        cwd: '/repo',
      })

      logSpy.mockRestore()
    })

    describe('of a project that inup does not install', () => {
      const inTemplate = (pkg: object, name = 'a') => ({
        ...pkg,
        // The other tests share these packages, and a run marks what it upgrades.
        applied: undefined,
        packageJsonPath: `/repo/templates/${name}/package.json`,
      })
      const printed = async (options: object) => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        await new HeadlessRunner({ cwd: '/repo' }).run(options)
        return String(log.mock.calls.at(-1)?.[0])
      }
      const a = { packageJsonPath: '/repo/templates/a/package.json', reason: 'neverInstalled' }

      beforeEach(() => {
        mocks.scanResult.mockImplementation(async () => [
          { ...OUTDATED },
          // Only a peer range, which is never written, and a major that this run doesn't take.
          inTemplate(LODASH_PEER, 'b'),
          inTemplate(MAJOR_ONLY, 'c'),
          inTemplate(OUTDATED),
          inTemplate(MINOR_ONLY),
        ])
      })

      it('lists the files that were written in the JSON report', async () => {
        const report = JSON.parse(await printed({ apply: true, json: true }))
        expect(report.notInstalled).toEqual([a])
        expect(JSON.parse(await printed({ json: true }))).not.toHaveProperty('notInstalled')
      })

      it('lists them in the order of the files, as the other lists do', async () => {
        mocks.scanResult.mockImplementation(async () => [
          inTemplate(OUTDATED, 'a-b'),
          inTemplate(MINOR_ONLY),
        ])
        const report = JSON.parse(await printed({ apply: true, json: true }))
        expect(report.notInstalled).toEqual([
          a,
          { ...a, packageJsonPath: '/repo/templates/a-b/package.json' },
        ])
      })

      it('lists none that --verify put back', async () => {
        mocks.upgradePackages.mockResolvedValueOnce([])
        const report = JSON.parse(await printed({ apply: true, json: true }))
        expect(report.notInstalled).toEqual([])
      })

      it('tells an agent beforehand', async () => {
        expect(await printed({ agent: true })).toContain(
          'templates and fixtures: templates/a/package.json, templates/c/package.json. To'
        )
      })
    })

    it('--apply without --json runs the upgrader in non-quiet mode', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED])

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'minor' })

      expect(mocks.upgraderCtor).toHaveBeenCalledWith(expect.anything(), {
        quiet: false,
        places: mocks.installPlaces,
        cwd: '/repo',
      })
    })

    it('defaults to target=minor when --apply is given without a target', async () => {
      mocks.scanResult.mockResolvedValue([OUTDATED, MAJOR_ONLY])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices).toHaveLength(1)
      expect(choices[0]).toMatchObject({ name: 'axios', upgradeType: 'range' })
      logSpy.mockRestore()
    })

    it('skips packages whose target version is empty', async () => {
      mocks.scanResult.mockResolvedValue([{ ...OUTDATED, rangeVersion: '' }, UP_TO_DATE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'minor' })

      expect(mocks.upgradePackages).not.toHaveBeenCalled()
      logSpy.mockRestore()
    })

    it('target=minor writes a prerelease bump with the original prefix preserved', async () => {
      mocks.scanResult.mockResolvedValue([PRERELEASE, UP_TO_DATE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'minor' })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices).toHaveLength(1)
      expect(choices[0]).toMatchObject({
        name: 'vuetify-nuxt-module',
        upgradeType: 'range',
        targetVersion: '^1.0.0-rc.3',
      })
      logSpy.mockRestore()
    })

    it('target=patch resolves the highest same-tuple prerelease from the pool', async () => {
      mocks.scanResult.mockResolvedValue([PRERELEASE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'patch' })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices).toHaveLength(1)
      expect(choices[0].targetVersion).toBe('^1.0.0-rc.3')
      logSpy.mockRestore()
    })

    it('target=latest takes the effective latest on the prerelease channel', async () => {
      mocks.scanResult.mockResolvedValue([PRERELEASE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo' }).run({ apply: true, target: 'latest' })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices[0]).toMatchObject({
        upgradeType: 'latest',
        targetVersion: '^1.0.0-rc.3',
      })
      logSpy.mockRestore()
    })

    it('--save-exact writes the bare prerelease version', async () => {
      mocks.scanResult.mockResolvedValue([PRERELEASE])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await new HeadlessRunner({ cwd: '/repo', saveExact: true }).run({
        apply: true,
        target: 'minor',
      })

      const choices = mocks.upgradePackages.mock.calls[0][0]
      expect(choices[0].targetVersion).toBe('1.0.0-rc.3')
      logSpy.mockRestore()
    })
  })

  it('plain report shows a prerelease bump without the (major) tag', async () => {
    mocks.scanResult.mockResolvedValue([PRERELEASE])
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({})

    const output = String(logSpy.mock.calls[0][0])
    expect(output).toContain('vuetify-nuxt-module')
    expect(output).toContain('1.0.0-rc.3')
    expect(output).not.toContain('(major)')
    logSpy.mockRestore()
  })

  it('stringifies non-Error failures before exiting', async () => {
    mocks.scanResult.mockRejectedValue('string failure')
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new HeadlessRunner({ cwd: '/repo' }).run({ json: true })

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('string failure'))
    expect(exitSpy).toHaveBeenCalledWith(2)
    exitSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('resolves the package manager from its options when applying', async () => {
    // The package manager is only resolved when --apply hands work to the upgrader.
    const { PackageManagerDetector } = await import('../../../../src/shared/package-manager')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new HeadlessRunner({ packageManager: 'pnpm' }).run({ apply: true })
    expect(vi.mocked(PackageManagerDetector.resolve)).toHaveBeenCalledWith({
      packageManager: 'pnpm',
    })
    logSpy.mockRestore()
  })
})
