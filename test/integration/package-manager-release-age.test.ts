import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A project that asks its package manager for a release-age cooldown gets the same one from inup,
 * with nothing to set twice. inup would otherwise write a version the install then refuses.
 *
 * Real chain against a registry on this machine: `runCli` → package manager detection → its config →
 * detector → `--apply` write. Only the install is stubbed.
 */

const mocks = vi.hoisted(() => ({ spawnSync: vi.fn(), home: '' }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawnSync: mocks.spawnSync }
})

import { runCli } from '../../src/cli'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import {
  CONFIGS,
  ENV,
  FILES,
  PACKAGES as MADE_UP,
  MEMBER_CONFIGS,
} from '../fixtures/release-age-configs.mjs'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { startRegistry } from '../helpers/local-registry.mjs'

const AGES = { '1.2.0': 1, '1.1.0': 24 * 30, '1.0.0': 24 * 60 }
const PACKAGES = { ...MADE_UP, react: AGES, webpack: AGES }

const MANIFEST = `{
  "name": "fixture",
  "dependencies": {
    "react": "^1.0.0",
    "webpack": "^1.0.0"
  }
}
`

describe("the package manager's own release-age cooldown", () => {
  let projectDir: string
  let stderr: string[]
  let registry: Awaited<ReturnType<typeof startRegistry>>
  let restoreNpmConfig: () => void

  beforeAll(async () => {
    registry = await startRegistry(PACKAGES)
    setEtagCacheEnabled(false)
  })

  afterAll(async () => {
    setEtagCacheEnabled(true)
    await registry.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    stderr = []
    vi.spyOn(console, 'error').mockImplementation((message) => {
      stderr.push(stripVTControlCharacters(String(message)))
    })
    mocks.spawnSync.mockReturnValue({ status: 0, signal: null })
    projectDir = mkdtempSync(join(tmpdir(), 'inup-pm-age-'))
    mocks.home = join(projectDir, 'home')
    mkdirSync(mocks.home)
    restoreNpmConfig = isolateNpmConfig(projectDir)
    write('package.json', MANIFEST)
    write('.npmrc', '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    restoreNpmConfig()
    rmSync(projectDir, { recursive: true, force: true })
  })

  /** Every `.npmrc` also names the registry. */
  const write = (path: string, content: string) => {
    const file = join(projectDir, path)
    mkdirSync(dirname(file), { recursive: true })
    const isNpmrc = path.endsWith('.npmrc')
    writeFileSync(file, isNpmrc ? `registry=${registry.url}\n${content}` : content)
  }

  const run = async (flags: Record<string, unknown> = {}) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    clearPackageCache()
    clearRegistryTargetCache()
    const options = {
      dir: projectDir,
      exclude: '',
      ignore: '',
      maxDepth: '10',
      audit: false,
      native: false,
    }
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
      write(lockFile, '')
      write(configFile, config)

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
    write('pnpm-lock.yaml', '')
    write('pnpm-workspace.yaml', 'minimumReleaseAge: 1440\n')

    await run({ apply: true })

    expect(readFileSync(join(projectDir, 'package.json'), 'utf8')).toBe(
      MANIFEST.replaceAll('^1.0.0', '^1.1.0')
    )
  }, 20_000)

  it('leaves another package manager’s setting alone, and an explicit 0 turns it off', async () => {
    write('package-lock.json', '')
    write('pnpm-workspace.yaml', 'minimumReleaseAge: 1440\n')
    expect(latest(await run())).toEqual({ react: '1.2.0', webpack: '1.2.0' })

    write('.npmrc', 'min-release-age=1\n')
    expect(latest(await run())).toEqual({ react: '1.1.0', webpack: '1.1.0' })
    const off = await run({ minimumReleaseAge: '0' })
    expect(latest(off)).toEqual({ react: '1.2.0', webpack: '1.2.0' })
    expect(off).not.toHaveProperty('cooldown')
    expect(off).not.toHaveProperty('installedInCooldown')
  }, 20_000)

  // `test/e2e/release-age.mjs` asks the real package managers the same.
  it.each(CONFIGS)(
    'offers no more than $pm installs with $name',
    async ({ pm, project, home, offers }) => {
      for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value)
      const { [pm]: files } = FILES
      const dependencies = Object.fromEntries(Object.keys(MADE_UP).map((name) => [name, '^1.0.0']))
      write('package.json', JSON.stringify({ name: 'fixture', dependencies }))
      write(files.lock, '')
      write(files.project, project)
      if (home) write(join('home', files.home), home)

      expect(Object.keys(latest(await run())).sort()).toEqual([...offers].sort())
      expect(stderr.join('\n')).not.toContain('Warning')
    },
    20_000
  )

  it.each(MEMBER_CONFIGS)(
    "started in a member of a workspace, goes by the root's $pm config",
    async ({ pm, root, member }) => {
      const { project, lock } = FILES[pm]
      write('package.json', '{ "name": "root", "private": true, "workspaces": ["packages/*"] }')
      write(lock, '')
      write(project, root)
      write('packages/a/package.json', '{ "name": "a", "dependencies": { "react": "^1.0.0" } }')
      write(join('packages/a', project), member)

      await run({ dir: join(projectDir, 'packages/a'), apply: true })

      const written = readFileSync(join(projectDir, 'packages/a/package.json'), 'utf8')
      expect(JSON.parse(written).dependencies).toEqual({ react: '^1.1.0' })
    },
    20_000
  )

  it('goes by the workspace in a member that keeps a lockfile of another kind', async () => {
    write('pnpm-workspace.yaml', 'packages: ["packages/*"]\nminimumReleaseAge: 1440\n')
    write('pnpm-lock.yaml', '')
    write('packages/a/package.json', '{ "name": "a", "dependencies": { "react": "^1.0.0" } }')
    write('packages/a/package-lock.json', '{}')

    const report = await run({ dir: join(projectDir, 'packages/a') })
    expect(latest(report)).toEqual({ react: '1.1.0' })
    expect(report.cooldown.source).toBe('pnpm-workspace.yaml')
  }, 20_000)
})
