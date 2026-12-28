import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What a run says about the vulnerabilities of the installed version and of the ones it offers. npm
 * answers only for the versions it was asked about, and `npm audit` asks about the installed ones:
 * here, too, a version is called safe, or a fix, only after a registry was asked about it. And a
 * known vulnerability is named even when there is nothing to upgrade to.
 *
 * Real chain from `runCli` to the report. Only the registry's versions, its advisory endpoint and
 * the install are stubbed.
 */

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn(), spawnSync: vi.fn(), home: '' }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawnSync: mocks.spawnSync }
})

import { runCli } from '../../src/cli'
import {
  type AdvisoryEndpointOptions,
  advisoryEndpoint,
  type Hole,
} from '../helpers/advisory-endpoint'

const HOUR = 3_600_000
/** Newest first; the ones published an hour ago are marked. */
const PACKAGES: Record<string, string[]> = {
  vite: ['8.4.6', '8.3.6', '8.2.4', '8.2.0'],
  swiper: ['12.1.2', '6.8.4', '6.5.0'],
  capped: ['2.0.0', '1.0.0'],
  request: ['2.88.2'],
  worse: ['1.5.0', '1.0.0'],
  waiting: ['1.0.1 new', '1.0.0'],
  fine: ['1.5.0', '1.0.0'],
  current: ['1.0.0'],
  missing: [],
}
const HOLES: Record<string, Hole[]> = {
  vite: [
    {
      ghsa: 'GHSA-vite',
      severity: 'critical',
      ranges: { 11: '>=8.2.0 <8.2.5', 12: '>=8.3.0 <8.3.7' },
    },
  ],
  swiper: [
    { ghsa: 'GHSA-old', severity: 'critical', ranges: { 21: '<6.5.1' } },
    { ghsa: 'GHSA-next', severity: 'critical', ranges: { 22: '>=6.5.1 <12.1.2' } },
  ],
  capped: [{ ghsa: 'GHSA-capped', severity: 'high', ranges: { 31: '<2.0.0' } }],
  request: [{ ghsa: 'GHSA-request', severity: 'moderate', ranges: { 41: '<=2.88.2' } }],
  worse: [{ ghsa: 'GHSA-worse', severity: 'high', ranges: { 51: '>=1.4.0' } }],
  waiting: [{ ghsa: 'GHSA-waiting', severity: 'high', ranges: { 61: '<1.0.1' } }],
  missing: [{ ghsa: 'GHSA-missing', severity: 'low', ranges: { 71: '<9.0.0' } }],
}

interface Setup extends AdvisoryEndpointOptions {
  installed?: Record<string, string>
  files?: Record<string, string>
  flags?: Record<string, unknown>
}

describe('what is said about the vulnerabilities of a version', () => {
  let root: string
  const originalExitCode = process.exitCode

  const write = (path: string, content: unknown) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.spawnSync.mockReturnValue({ status: 0, signal: null })
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const packageName of names) {
          const listed = PACKAGES[packageName].map((version) => version.split(' '))
          const allVersions = listed.map(([version]) => version)
          const publishTimes = Object.fromEntries(
            listed.map(([version, isNew]) => [
              version,
              new Date(Date.now() - (isNew ? 1 : 9999) * HOUR).toISOString(),
            ])
          )
          const latestVersion = allVersions[0] ?? 'unknown'
          opts.onPackageReady?.({
            packageName,
            data: { latestVersion, allVersions, publishTimes },
          })
        }
      }
    )
    root = mkdtempSync(join(tmpdir(), 'inup-vulnerable-'))
    mocks.home = join(root, 'home')
    mkdirSync(mocks.home)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  const run = async (
    dependencies: Record<string, string>,
    { installed = {}, files = {}, flags = {}, ...endpoint }: Setup = {}
  ) => {
    const { asked, fetch } = advisoryEndpoint(HOLES, endpoint)
    vi.stubGlobal('fetch', fetch)
    write('package-lock.json', '{}')
    write('package.json', { name: 'root', dependencies })
    for (const [name, version] of Object.entries(installed)) {
      write(`node_modules/${name}/package.json`, { name, version })
    }
    for (const [path, content] of Object.entries(files)) write(path, content)
    const printed = { log: [] as string[], error: [] as string[] }
    for (const stream of ['log', 'error'] as const) {
      vi.spyOn(console, stream).mockImplementation((message) => {
        printed[stream].push(stripVTControlCharacters(String(message)))
      })
    }
    process.exitCode = 0
    await runCli({ dir: root, exclude: '', ignore: '', maxDepth: '10', native: false, ...flags })
    const stdout = printed.log.join('\n')
    return { stdout, stderr: printed.error.join('\n'), exitCode: process.exitCode, asked }
  }
  const agent = (dependencies: Record<string, string>, setup: Setup = {}) =>
    run(dependencies, { ...setup, flags: { agent: true, ...setup.flags } })
  const json = async (dependencies: Record<string, string>, setup: Setup = {}) => {
    const result = await run(dependencies, { ...setup, flags: { json: true, ...setup.flags } })
    return { ...result, report: JSON.parse(result.stdout) }
  }
  const section = (report: string, title: string) =>
    report
      .split('\n## ')
      .find((part) => part.startsWith(`${title}\n`))
      ?.split('\n')
      .slice(2)
      .join('\n')
      .trimEnd()

  // The real CLI chain loads cold through dynamic imports: give a busy runner room.
  const SLOW = 20_000

  describe('the installed version', () => {
    it(
      'is not called safe because npm only gave the range of the declared one',
      async () => {
        const { stdout } = await agent({ vite: '^8.2.4' }, { installed: { vite: '8.3.6' } })
        expect(stdout).not.toContain('not affected')
        expect(section(stdout, 'Vulnerable: a compatible update fixes it')).toBe(
          [
            '- vite ^8.2.4 → 8.4.6: critical, 1 advisory, the installed 8.3.6 is affected too',
            '  - critical: GHSA-vite (affects >=8.2.0 <8.2.5 || >=8.3.0 <8.3.7) https://github.com/advisories/GHSA-vite',
            '  - installed 8.3.6, declared in package.json',
          ].join('\n')
        )
      },
      SLOW
    )

    it(
      'is called safe after npm was asked about it',
      async () => {
        const { stdout, asked } = await agent({ vite: '^8.2.4' }, { installed: { vite: '8.4.6' } })
        expect(stdout).toContain('critical, 1 advisory, but the installed 8.4.6 is not affected')
        expect(asked[1].vite).toContain('8.4.6')
      },
      SLOW
    )

    it(
      'counts when only it is vulnerable, not the declared one',
      async () => {
        const { stdout } = await agent({ vite: '^8.2.5' }, { installed: { vite: '8.3.6' } })
        expect(stdout).toContain('vulnerable: 1.')
        expect(section(stdout, 'Vulnerable: a compatible update fixes it')).toContain(
          '- vite ^8.2.5 → 8.4.6: critical, 1 advisory on the installed 8.3.6\n'
        )
      },
      SLOW
    )

    it(
      'comes with a vulnerability in --json, and what is known about it',
      async () => {
        const { report } = await json(
          { vite: '^8.2.4', fine: '^1.0.0' },
          { installed: { vite: '8.3.6', fine: '1.0.0' } }
        )
        const [fine, vite] = report.outdated
        expect(vite.installed).toBe('8.3.6')
        expect(vite.advisoriesByVersion).toEqual({
          '8.3.6': [expect.objectContaining({ title: 'GHSA-vite' })],
          '8.4.6': [],
        })
        expect(vite.vulnerability).toMatchObject({ count: 1, fixedByRange: true })
        // Nothing is asked, or looked up, that the report doesn't need.
        expect(fine).not.toHaveProperty('installed')
        expect(fine).not.toHaveProperty('advisoriesByVersion')
      },
      SLOW
    )
  })

  describe('an update', () => {
    it(
      'is not called a fix when it has another vulnerability',
      async () => {
        const { report } = await json({ swiper: '^6.5.0' })
        const [swiper] = report.outdated
        expect(swiper.vulnerability).toMatchObject({
          count: 1,
          fixedByRange: false,
          fixedByLatest: true,
          advisories: [{ title: 'GHSA-old', fixedByRange: true, fixedByLatest: true }],
        })
        expect(swiper.advisoriesByVersion['6.8.4']).toEqual([
          expect.objectContaining({ title: 'GHSA-next', severity: 'critical' }),
        ])

        const { stdout } = await agent({ swiper: '^6.5.0' })
        expect(section(stdout, 'Vulnerable: only a breaking update fixes it')).toContain(
          '- swiper ^6.5.0 → 6.8.4, breaking 12.1.2: critical, 1 advisory; 6.8.4 has a known vulnerability too: critical, GHSA-next https://github.com/advisories/GHSA-next\n'
        )
        const plain = await run({ swiper: '^6.5.0' }, { flags: { check: true } })
        expect(plain.stdout).toContain('[vuln: 1 critical → fixed by latest only]')
      },
      SLOW
    )

    it(
      'is not called done once --apply wrote a vulnerable version',
      async () => {
        const { stdout } = await agent({ swiper: '^6.5.0' }, { flags: { apply: true } })
        expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).dependencies).toEqual({
          swiper: '^6.8.4',
        })
        expect(stdout).toContain('vulnerable: 1.')
        expect(section(stdout, 'Vulnerable: only a breaking update fixes it')).toContain(
          '- swiper ^6.8.4 → 12.1.2: critical, 1 advisory\n  - critical: GHSA-next'
        )

        const worse = await agent({ worse: '^1.0.0' }, { flags: { apply: true } })
        expect(worse.stdout).not.toContain('No updates left')
        expect(section(worse.stdout, 'Vulnerable: no update fixes everything')).toContain(
          '- worse ^1.5.0: high, 1 advisory; there is no newer version\n'
        )
      },
      SLOW
    )

    it(
      'says so when it brings a vulnerability in',
      async () => {
        const { stdout } = await agent({ worse: '^1.0.0' })
        expect(stdout).toContain('vulnerable: 0.')
        expect(section(stdout, 'Compatible updates')).toContain(
          '- worse ^1.0.0 → 1.5.0: 1.5.0 has a known vulnerability: high, GHSA-worse https://github.com/advisories/GHSA-worse\n'
        )
      },
      SLOW
    )
  })

  describe('the second question', () => {
    it(
      'is one request, and only asked when there is something to say',
      async () => {
        const all = { vite: '^8.2.4', swiper: '^6.5.0', fine: '^1.0.0', current: '^1.0.0' }
        const { asked } = await json(all)
        expect(asked).toHaveLength(2)
        expect(Object.keys(asked[1]).sort()).toEqual(['swiper', 'vite'])
        expect(new Set(asked[1].swiper)).toEqual(new Set(['6.8.4', '12.1.2', '6.5.0']))

        expect((await json({ fine: '^1.0.0' })).asked).toHaveLength(1)
        expect((await run({ fine: '^1.0.0' })).asked).toHaveLength(1)
        expect((await agent({ current: '^1.0.0' })).asked).toHaveLength(1)
        expect((await agent(all, { flags: { audit: false } })).asked).toHaveLength(0)
      },
      SLOW
    )

    it.each([
      ['fails', { status: (request: number) => (request === 0 ? 200 : 503) }],
      ['is answered for the first version only', { looksAt: ([first]: string[]) => [first] }],
      ['is answered for the last one only', { looksAt: (all: string[]) => all.slice(-1) }],
    ])(
      'leaves what was asked unknown when it %s',
      async (_, endpoint) => {
        const setup = { ...endpoint, installed: { vite: '8.4.6' } }
        const { stdout, stderr } = await agent({ vite: '^8.2.4' }, setup)
        expect(stdout).not.toContain('not affected')
        expect(section(stdout, 'Vulnerable: whether an update fixes it was not checked')).toContain(
          '- vite ^8.2.4 → 8.4.6: critical, 1 advisory\n'
        )
        expect(section(stdout, 'Not checked')).toBe(
          '- Vulnerabilities of the installed and the newer versions unknown, the advisory request failed: vite'
        )
        expect(stderr).toContain(
          'Warning: the installed and the newer versions could not be checked for vulnerabilities at https://registry.npmjs.org'
        )

        const { report } = await json({ vite: '^8.2.4' }, setup)
        const [vite] = report.outdated
        expect(vite.vulnerability).toMatchObject({
          fixUnknown: true,
          fixedByRange: false,
          fixedByLatest: false,
          advisories: [{ fixedByRange: false, fixedByLatest: false }],
        })
        expect(vite.advisoriesByVersion).toEqual({})

        const plain = await run({ vite: '^8.2.4' }, setup)
        expect(plain.stdout).toContain(
          '[vuln: 1 critical → not checked whether an upgrade fixes it]'
        )
      },
      SLOW
    )
  })

  describe('a known vulnerability without an update', () => {
    it(
      'is named in every report, and fails no build',
      async () => {
        const dependencies = { request: '^2.88.2', current: '^1.0.0' }
        const { stdout } = await agent(dependencies)
        expect(stdout).not.toContain('no updates.')
        expect(stdout).toContain('vulnerable: 1.')
        expect(section(stdout, 'Vulnerable: no update fixes everything')).toContain(
          '- request ^2.88.2: moderate, 1 advisory; there is no newer version\n'
        )

        const { report } = await json(dependencies)
        expect(report.outdated).toEqual([])
        expect(report.summary).toMatchObject({ outdated: 0, vulnerable: 1 })
        expect(report.vulnerableWithoutUpdate).toEqual([
          expect.objectContaining({
            name: 'request',
            current: '^2.88.2',
            latest: '2.88.2',
            reason: 'noFix',
            vulnerability: expect.objectContaining({ count: 1, highestSeverity: 'moderate' }),
          }),
        ])

        const plain = await run(dependencies, { flags: { check: true } })
        expect(plain.stdout).not.toContain('up to date')
        expect(plain.stdout).toContain(
          [
            '1 package(s) have a known vulnerability that no upgrade on offer fixes:',
            '  request  ^2.88.2  [vuln: 1 moderate → no newer version]',
          ].join('\n')
        )
        expect(plain.exitCode).toBe(0)
      },
      SLOW
    )

    it(
      'says that ignoreMajor holds the fix back',
      async () => {
        const setup = { files: { 'inup.config.json': '{ "ignoreMajor": ["capped"] }' } }
        const { stdout } = await agent({ capped: '^1.0.0' }, setup)
        expect(section(stdout, 'Vulnerable: the fix is held back')).toContain(
          '- capped ^1.0.0: high, 1 advisory; 2.0.0 fixes it, but ignoreMajor in the config holds it back\n'
        )
        const { report } = await json({ capped: '^1.0.0' }, setup)
        expect(report.vulnerableWithoutUpdate).toEqual([
          expect.objectContaining({ name: 'capped', reason: 'ignoreMajor', latest: '2.0.0' }),
        ])
        const plain = await run({ capped: '^1.0.0' }, { ...setup, flags: { check: true } })
        expect(plain.stdout).toContain(
          '  capped  ^1.0.0  [vuln: 1 high → fixed by 2.0.0, which ignoreMajor holds back]'
        )
        expect(plain.exitCode).toBe(0)
      },
      SLOW
    )

    it(
      'says that the cooldown holds the fix back, for how long, and how to take it',
      async () => {
        const setup = { flags: { minimumReleaseAge: '10080' } }
        const { stdout } = await agent({ waiting: '^1.0.0' }, setup)
        expect(section(stdout, 'Vulnerable: the fix is held back')).toContain(
          '- waiting ^1.0.0: high, 1 advisory; 1.0.1 fixes it, but the release-age cooldown holds it back (6d left). To take it now: `add "waiting@1.0.1" to minimumReleaseAgeExclude in the inup config file`\n'
        )
        const { report } = await json({ waiting: '^1.0.0' }, setup)
        expect(report.vulnerableWithoutUpdate).toEqual([
          expect.objectContaining({ name: 'waiting', reason: 'heldByCooldown' }),
        ])
        expect(report.heldByCooldown[0].vulnerability.heldFix.version).toBe('1.0.1')
      },
      SLOW
    )

    it(
      'says when the lookup failed, so whether there is a fix is unknown',
      async () => {
        const { stdout } = await agent({ missing: '^1.0.0' })
        expect(section(stdout, 'Vulnerable: whether an update fixes it was not checked')).toContain(
          '- missing ^1.0.0: low, 1 advisory\n'
        )
        const { report } = await json({ missing: '^1.0.0' })
        expect(report.vulnerableWithoutUpdate).toEqual([
          expect.objectContaining({ name: 'missing', reason: 'notChecked' }),
        ])
      },
      SLOW
    )
  })

  describe('what was not checked', () => {
    it(
      'is said when the audit fails and nothing is outdated',
      async () => {
        const down = { status: () => 503 }
        const { stdout } = await agent({ current: '^1.0.0' }, down)
        expect(stdout).toContain(
          'Scanned 1 declared dependency: no updates.\nVulnerabilities were not checked.'
        )
        expect(section(stdout, 'Not checked')).toBe(
          '- Vulnerabilities unknown, `https://registry.npmjs.org` did not answer the advisory request (`API returned HTTP 503`): current'
        )
        const { report } = await json({ current: '^1.0.0' }, down)
        expect(report.summary).toMatchObject({ outdated: 0, vulnerable: null, auditFailed: 1 })
        expect(report.unaudited).toEqual([
          {
            registry: 'https://registry.npmjs.org',
            reason: 'API returned HTTP 503',
            packages: ['current'],
          },
        ])
        const plain = await run({ current: '^1.0.0' }, down)
        expect(plain.stdout).toContain('1 package(s) were not checked for known vulnerabilities.')
      },
      SLOW
    )

    it(
      'names the packages the config ignores',
      async () => {
        const setup = { files: { 'inup.config.json': '{ "ignore": ["request"] }' } }
        const dependencies = { request: '^2.88.2', current: '^1.0.0' }
        const { stdout, asked } = await agent(dependencies, setup)
        expect(section(stdout, 'Not checked')).toBe(
          '- Ignored by the config, so neither updates nor vulnerabilities were looked up: request'
        )
        expect(asked[0]).not.toHaveProperty('request')
        expect((await json(dependencies, setup)).report.ignored).toEqual(['request'])
        expect((await run(dependencies, setup)).stdout).toContain(
          '1 package(s) were not checked, because the config ignores them: request.'
        )
      },
      SLOW
    )
  })
})
