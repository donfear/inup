import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The picker lists upgrades, and closes by itself when there are none. What it says then is all that
 * people see of the run, so a known vulnerability without an upgrade has to be in it.
 *
 * Real chain: runner → detector → audit → picker, in a pretended terminal. Only the registry and the
 * advisory endpoint are stubbed.
 */

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn() }))

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

vi.mock('../../src/shared/config/user-config', () => ({
  configManager: {
    getTheme: vi.fn(() => null),
    setTheme: vi.fn(),
    getFilters: vi.fn(() => null),
    setFilters: vi.fn(),
    getNetworkProfile: vi.fn(() => null),
    setNetworkProfile: vi.fn(),
  },
}))

import { UpgradeRunner } from '../../src/app/upgrade-runner'
import { type AdvisoryEndpointOptions, advisoryEndpoint } from '../helpers/advisory-endpoint'
import { installFakeStdin } from '../helpers/fake-stdin'
import { captureStdout } from '../helpers/terminal-capture'

const HOLES = {
  request: [{ ghsa: 'GHSA-request', severity: 'moderate', ranges: { 1: '<=2.88.2' } }],
}

describe('the picker with nothing to pick', () => {
  let root: string

  const lastWords = async (
    dependencies: Record<string, string>,
    { audit = true, ...endpoint }: AdvisoryEndpointOptions & { audit?: boolean } = {}
  ) => {
    vi.stubGlobal('fetch', advisoryEndpoint(HOLES, endpoint).fetch)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', dependencies }))
    const stdin = installFakeStdin()
    const stdout = captureStdout({ columns: 100, rows: 30, isTTY: true })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await new UpgradeRunner({ cwd: root, audit }).run()
      return stripVTControlCharacters(log.mock.calls.join('\n'))
    } finally {
      log.mockRestore()
      stdout.restore()
      stdin.restore()
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-picker-'))
    writeFileSync(join(root, 'package-lock.json'), '{}\n')
    writeFileSync(join(root, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const packageName of names) {
          // What the registry client hands back once every retry has failed.
          if (packageName === 'lost') {
            const data = { latestVersion: 'unknown', allVersions: [] }
            opts.onPackageReady?.({ packageName, data })
            continue
          }
          const latestVersion = packageName === 'request' ? '2.88.2' : '1.0.0'
          const data = {
            latestVersion,
            allVersions: packageName === 'tagged' ? ['1000.0.0', latestVersion] : [latestVersion],
            latestTag: latestVersion,
          }
          opts.onPackageReady?.({ packageName, data })
        }
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it('names a known vulnerability instead of "up to date"', async () => {
    const printed = await lastWords({ request: '^2.88.2', current: '^1.0.0' })
    expect(printed).not.toContain('up to date')
    expect(printed).toContain(
      '1 package(s) have a known vulnerability that no upgrade on offer fixes:\n  request  ^2.88.2  [vuln: 1 moderate]'
    )
  }, 30_000)

  it('names a newer version that it does not offer instead of "up to date"', async () => {
    const printed = await lastWords({ tagged: '^1.0.0', current: '^1.0.0' })
    expect(printed).toBe(
      "No updates found.\nNot offered (1):\n  tagged  1000.0.0  above the registry's latest tag (1.0.0)"
    )
  }, 30_000)

  it('says when nobody could be asked', async () => {
    expect(await lastWords({ request: '^2.88.2' }, { status: () => 503 })).toContain(
      '1 package(s) could not be checked for known vulnerabilities — the audit failed.'
    )
  }, 30_000)

  it.each([
    [{ current: '^1.0.0' }, 'No updates found, but 1 package.json file(s) could not be read.'],
    [
      { current: '^1.0.0', lost: '^1.0.0' },
      'No updates found, but 1 package(s) could not be checked and 1 package.json file(s) could not be read.',
    ],
  ])(
    'is not "up to date" with a package.json that cannot be read: %j',
    async (declared, words) => {
      mkdirSync(join(root, 'packages', 'a'), { recursive: true })
      writeFileSync(join(root, 'packages', 'a', 'package.json'), '{ "name": "a", }\n')
      const printed = await lastWords(declared)

      expect(printed).not.toContain('up to date')
      expect(printed).toContain(words)
    },
    30_000
  )

  it('says that it is the lookup where nothing else was left unchecked', async () => {
    expect(await lastWords({ current: '^1.0.0', lost: '^1.0.0' })).toBe(
      '⚠️  No updates found, but 1 package(s) could not be checked — the registry lookup failed.'
    )
  }, 30_000)

  it('is "up to date" without any, and with --no-audit', async () => {
    const clean = '✅ Everything is up to date — no upgrades needed.'
    expect(await lastWords({ current: '^1.0.0' })).toBe(clean)
    expect(await lastWords({ request: '^2.88.2' }, { audit: false })).toBe(clean)
  }, 30_000)
})
