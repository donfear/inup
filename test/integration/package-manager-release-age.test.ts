import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A project that asks its package manager for a release-age cooldown gets the same one from inup,
 * with nothing to set twice. inup would otherwise write a version the install then refuses.
 *
 * Real chain — `runCli` → package manager detection → its config → detector → `--apply` write.
 * Only the registry and the install are stubbed.
 */

const mocks = vi.hoisted(() => ({
  fetchPackageVersions: vi.fn(),
  spawnSync: vi.fn(),
  home: '',
}))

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

const HOUR = 3_600_000
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString()

describe("the package manager's own release-age cooldown", () => {
  let projectDir: string
  let stderr: string[]

  beforeEach(() => {
    vi.clearAllMocks()
    stderr = []
    vi.spyOn(console, 'error').mockImplementation((message) => {
      stderr.push(stripVTControlCharacters(String(message)))
    })
    mocks.spawnSync.mockReturnValue({ status: 0, signal: null })
    mocks.fetchPackageVersions.mockImplementation(
      async (
        names: string[],
        opts: { fullMetadata?: boolean; onPackageReady?: (result: unknown) => void }
      ) => {
        // Publish times only come with the full metadata, as on the real registry.
        const publishTimes = opts.fullMetadata
          ? { '1.2.0': ago(1), '1.1.0': ago(24 * 30), '1.0.0': ago(24 * 60) }
          : undefined
        for (const packageName of names) {
          const data = {
            latestVersion: '1.2.0',
            allVersions: ['1.2.0', '1.1.0', '1.0.0'],
            publishTimes,
          }
          opts.onPackageReady?.({ packageName, data })
        }
      }
    )
    projectDir = mkdtempSync(join(tmpdir(), 'inup-pm-age-'))
    mocks.home = join(projectDir, 'home')
    mkdirSync(mocks.home)
    writeFileSync(
      join(projectDir, 'package.json'),
      '{"name":"fixture","dependencies":{"react":"^1.0.0","webpack":"^1.0.0"}}\n'
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(projectDir, { recursive: true, force: true })
  })

  const run = async (flags: Record<string, unknown> = {}) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const options = { dir: projectDir, exclude: '', ignore: '', maxDepth: '10', audit: false }
    await runCli({ ...options, json: true, ...flags })
    const report = JSON.parse(String(log.mock.calls.at(-1)?.[0]))
    log.mockRestore()
    return report
  }
  const latest = (report: { outdated: Array<{ name: string; latest: string }> }) =>
    Object.fromEntries(report.outdated.map(({ name, latest }) => [name, latest]))

  // The real CLI chain loads cold through dynamic imports: give a busy runner room.
  it.each([
    [
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'minimumReleaseAge: 1440\nminimumReleaseAgeExclude: ["webpack@1.2.0"]\n',
    ],
    ['yarn.lock', '.yarnrc.yml', 'npmMinimalAgeGate: 1d\nnpmPreapprovedPackages: [webpack]\n'],
    ['package-lock.json', '.npmrc', 'min-release-age=1\nmin-release-age-exclude[]=webpack\n'],
    [
      'bun.lock',
      'bunfig.toml',
      '[install]\nminimumReleaseAge = 86400\nminimumReleaseAgeExcludes = ["webpack"]\n',
    ],
  ])(
    'holds a fresh release back for %s projects',
    async (lockFile, configFile, config) => {
      writeFileSync(join(projectDir, lockFile), '')
      writeFileSync(join(projectDir, configFile), config)

      const report = await run()

      expect(latest(report)).toEqual({ react: '1.1.0', webpack: '1.2.0' })
      expect(report.heldByCooldown).toMatchObject([{ name: 'react', version: '1.2.0' }])
      expect(report.cooldown).toEqual({
        minimumReleaseAge: 1440,
        source: configFile,
        publishTimesAvailable: true,
      })
      expect(stderr).toContain(`Release-age cooldown: 1d, from ${configFile}`)
    },
    20_000
  )

  it('writes the version the install accepts', async () => {
    writeFileSync(join(projectDir, 'pnpm-lock.yaml'), '')
    writeFileSync(join(projectDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\n')

    await run({ apply: true })

    expect(readFileSync(join(projectDir, 'package.json'), 'utf8')).toBe(
      '{\n  "name": "fixture",\n  "dependencies": {\n    "react": "^1.1.0",\n    "webpack": "^1.1.0"\n  }\n}\n'
    )
  }, 20_000)

  it('leaves another package manager’s setting alone, and an explicit 0 turns it off', async () => {
    writeFileSync(join(projectDir, 'package-lock.json'), '')
    writeFileSync(join(projectDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\n')
    expect(latest(await run())).toEqual({ react: '1.2.0', webpack: '1.2.0' })

    writeFileSync(join(projectDir, '.npmrc'), 'min-release-age=1\n')
    expect(latest(await run())).toEqual({ react: '1.1.0', webpack: '1.1.0' })
    const off = await run({ minimumReleaseAge: '0' })
    expect(latest(off)).toEqual({ react: '1.2.0', webpack: '1.2.0' })
    expect(off).not.toHaveProperty('cooldown')
  }, 20_000)
})
