import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Real manifests on disk, real scan and collection — only the registry and the
// user's stored network profile are faked, so these tests cover exactly what a
// `--json`/`--check` run reads from an odd-but-valid repo.
const mocks = vi.hoisted(() => ({
  fetchPackageVersions: vi.fn(),
  startPackageVersionFetch: vi.fn(),
}))

// Which files the run reads in one go, on top of the scan's own reading.
const reads = vi.hoisted(() => [] as string[])
/** Which folders it lists in one go. Nothing else runs meanwhile, not even the keys of the picker. */
const listed = vi.hoisted(() => [] as string[])
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const readFileSync = (...args: Parameters<typeof fs.readFileSync>) => {
    reads.push(String(args[0]))
    return fs.readFileSync(...args)
  }
  const readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
    listed.push(String(args[0]))
    return fs.readdirSync(...args)
  }
  return { ...fs, readFileSync, readdirSync }
})

vi.mock('../../../../src/shared/registry/npm-registry', () => ({
  startPackageVersionFetch: mocks.startPackageVersionFetch,
}))

vi.mock('../../../../src/shared/config/user-config', () => ({
  configManager: { getNetworkProfile: () => null, setNetworkProfile: vi.fn() },
}))

import { PackageDetector } from '../../../../src/features/upgrade/package-detector'
import type { PackageVersionFetchOptions } from '../../../../src/shared/registry/npm-registry'
import type { StreamOutdatedPackagesInitialPayload } from '../../../../src/shared/types'
import { collectedFetch } from '../../../helpers/registry-fetch'

const BOM = '\uFEFF'

describe('PackageDetector over unusual manifests', () => {
  let repo: string

  const writeManifest = (dir: string, manifest: object, prefix = '') => {
    mkdirSync(join(repo, dir), { recursive: true })
    writeFileSync(
      join(repo, dir, 'package.json'),
      `${prefix}${JSON.stringify(manifest, null, 2)}\n`
    )
  }

  const scannedNames = async () => {
    const packages = await new PackageDetector({ cwd: repo }).streamOutdatedPackages(() => {})
    return packages.map((pkg) => pkg.name).sort()
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'inup-detector-manifests-'))
    mocks.startPackageVersionFetch.mockImplementation(collectedFetch(mocks.fetchPackageVersions))
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], options: { onPackageReady: (result: unknown) => void }) => {
        const data = { latestVersion: '2.0.0', allVersions: ['2.0.0', '1.0.0'] }
        for (const packageName of names) options.onPackageReady({ packageName, data })
        return new Map(names.map((name) => [name, data]))
      }
    )
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('scans root and nested manifests saved with a UTF-8 byte order mark', async () => {
    writeManifest('.', { name: 'root', dependencies: { alpha: '^1.0.0' } }, BOM)
    writeManifest('packages/a', { name: 'a', dependencies: { beta: '^1.0.0' } }, BOM)

    expect(await scannedNames()).toEqual(['alpha', 'beta'])
  })

  it('skips a dependency whose value is not a string and completes the run', async () => {
    writeManifest('.', { name: 'root', dependencies: { alpha: '^1.0.0' } })
    writeManifest('packages/a', { name: 'a', dependencies: { foo: null, beta: '^1.0.0' } })

    expect(await scannedNames()).toEqual(['alpha', 'beta'])
  })

  it('names the links it did not follow in one warning', async () => {
    const sibling = mkdtempSync(join(tmpdir(), 'inup-detector-sibling-'))
    try {
      writeFileSync(join(sibling, 'package.json'), '{"dependencies":{"beta":"^1.0.0"}}')
      writeManifest('.', { name: 'root', dependencies: { alpha: '^1.0.0' } })
      const warnings: string[] = []
      const scan = async () => {
        warnings.length = 0
        const packages = await new PackageDetector({ cwd: repo }).streamOutdatedPackages(
          (event) => event.type === 'warning' && warnings.push(event.payload.message)
        )
        return packages.map((pkg) => pkg.name)
      }
      const link = (name: string) => symlinkSync(sibling, join(repo, name), 'junction')

      link('b')
      link('a')
      expect(await scan()).toEqual(['alpha'])
      expect(warnings).toEqual([`⚠️  Not checked, because the link leads out of ${repo}: a, b`])

      for (const name of ['c', 'd', 'e', 'f', 'g']) link(name)
      await scan()
      expect(warnings).toEqual([expect.stringMatching(/: a, b, c, d, e and 2 more$/)])
    } finally {
      rmSync(sibling, { recursive: true, force: true })
    }
  })

  describe('pnpm patches', () => {
    const PATCHED = { pnpm: { patchedDependencies: { 'left@1.0.0': 'left.patch' } } }
    const pins = async (packageManager?: 'pnpm' | 'npm') => {
      const detector = new PackageDetector({ cwd: repo, packageManager })
      const packages = await detector.streamOutdatedPackages(() => {})
      const folder = (path: string) => relative(repo, dirname(path)).replaceAll('\\', '/')
      return Object.fromEntries(packages.map((pkg) => [folder(pkg.packageJsonPath), pkg.patchPins]))
    }

    it('count where pnpm installs, which --package-manager decides for every project', async () => {
      writeManifest('.', { ...PATCHED, dependencies: { left: '^1.0.0' } })
      writeFileSync(join(repo, 'package-lock.json'), '{}')
      expect(await pins()).toEqual({ '': undefined })
      expect(await pins('pnpm')).toEqual({ '': ['1.0.0'] })

      writeFileSync(join(repo, 'pnpm-lock.yaml'), '')
      rmSync(join(repo, 'package-lock.json'))
      expect(await pins()).toEqual({ '': ['1.0.0'] })
      expect(await pins('npm')).toEqual({ '': undefined })
    })

    it('are looked for without reading the package.json of each member a second time', async () => {
      writeManifest('.', {})
      writeFileSync(
        join(repo, 'pnpm-workspace.yaml'),
        'packages: [packages/*]\npatchedDependencies:\n  left@1.0.0: left.patch\n'
      )
      writeManifest('packages/a', { ...PATCHED, dependencies: { left: '^1.0.0' } })
      writeManifest('packages/b', { dependencies: { left: '^1.0.0' } })
      reads.length = 0

      expect(await pins()).toEqual({ 'packages/a': ['1.0.0'], 'packages/b': ['1.0.0'] })
      expect(reads.filter((file) => /packages.[ab].package\.json$/.test(file))).toEqual([])
    })

    it.each([
      ['a workspace', 'packages/*', '.'],
      ['a workspace that looks everywhere', '**', '.'],
      ['a member of a workspace that looks everywhere', '**', 'packages/a'],
    ])('are found without holding up the picker in %s', async (_, glob, start) => {
      writeManifest('.', {})
      writeFileSync(
        join(repo, 'pnpm-workspace.yaml'),
        `packages: ['${glob}']\npatchedDependencies:\n  left@1.0.0: left.patch\n`
      )
      writeManifest('packages/a', { dependencies: { left: '^1.0.0' } })
      for (const path of ['target/debug/deps', 'dist/assets', 'packages/a/build/server']) {
        mkdirSync(join(repo, path), { recursive: true })
      }
      listed.length = 0

      const detector = new PackageDetector({ cwd: join(realpathSync.native(repo), start) })
      const packages = await detector.streamOutdatedPackages(() => {})
      expect(packages.map(({ name, patchPins }) => [name, patchPins])).toEqual([
        ['left', ['1.0.0']],
      ])
      expect(listed).toEqual([])
    })

    it('count for a member that is a link', async () => {
      writeManifest('.', PATCHED)
      writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages: [packages/*]')
      writeManifest('src/a', { dependencies: { left: '^1.0.0' } })
      writeManifest('src/b', { dependencies: { left: '^1.0.0' } })
      mkdirSync(join(repo, 'packages'))
      symlinkSync(join(repo, 'src', 'a'), join(repo, 'packages', 'a'), 'junction')
      expect(await pins()).toEqual({ 'src/a': ['1.0.0'], 'src/b': undefined })
    })
  })

  it('resolves a lookup answered mid-scan only once every manifest has been read', async () => {
    // The root declares `shared` and the unpublished sibling `@org/utils`; another manifest
    // declares `shared` again, and the sibling's own manifest is the one that names it.
    writeManifest('.', { name: 'root', dependencies: { shared: '^1.0.0', '@org/utils': '^1.0.0' } })
    writeManifest('packages/app', { name: 'app', devDependencies: { shared: '~1.0.0' } })
    writeManifest('packages/utils', { name: '@org/utils', version: '1.0.0' })
    const answered: string[] = []
    // A registry that answers every package the moment the detector adds it, mid-scan.
    mocks.startPackageVersionFetch.mockImplementation((options: PackageVersionFetchOptions) => ({
      add: (names: Iterable<string>) => {
        for (const packageName of names) {
          answered.push(packageName)
          const data =
            packageName === 'shared'
              ? { latestVersion: '1.2.0', allVersions: ['1.2.0', '1.0.0'] }
              : { latestVersion: 'unknown', allVersions: [] }
          options.onPackageReady?.({ packageName, data })
        }
      },
      finish: async () => new Map(),
    }))
    const events: string[] = []
    let initial: StreamOutdatedPackagesInitialPayload | undefined

    const packages = await new PackageDetector({ cwd: repo }).streamOutdatedPackages((event) => {
      events.push(event.type)
      if (event.type === 'initial') initial = event.payload
    })

    expect(answered).toEqual(['@org/utils', 'shared'])
    // Nothing resolves before the scan has ended and the total is known.
    expect(events.indexOf('package')).toBeGreaterThan(events.indexOf('initial'))
    expect(initial?.progress.total).toBe(2)
    expect(initial?.currentVersions.get('shared')).toBe('^1.0.0')
    // Both declarations, though the answer came when only the root had been read.
    expect(packages.map((pkg) => [pkg.name, pkg.currentVersion])).toEqual([
      ['@org/utils', '^1.0.0'],
      ['shared', '^1.0.0'],
      ['shared', '~1.0.0'],
    ])
    // The sibling is one of the repo's own packages: unpublished is not a failed lookup.
    expect(packages[0].lookupFailed).toBeUndefined()
  })
})
