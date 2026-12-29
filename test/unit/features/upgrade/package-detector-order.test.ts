import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Real files and the real scan: only the time each file and folder takes is made up.
const mocks = vi.hoisted(() => ({ startPackageVersionFetch: vi.fn() }))

vi.mock('../../../../src/shared/registry/npm-registry', () => ({
  startPackageVersionFetch: mocks.startPackageVersionFetch,
}))

vi.mock('../../../../src/shared/config/user-config', () => ({
  configManager: { getNetworkProfile: () => null, setNetworkProfile: vi.fn() },
}))

import { PackageDetector } from '../../../../src/features/upgrade/package-detector'
import type { StreamOutdatedPackagesInitialPayload } from '../../../../src/shared/types'
import { collectedFetch } from '../../../helpers/registry-fetch'
import { shuffleDisk } from '../../../helpers/shuffled-disk.cjs'

describe('the order of what the detector finds', () => {
  let repo: string
  let restoreDisk = () => {}

  const write = (path: string, content: object | string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), typeof content === 'string' ? content : JSON.stringify(content))
  }

  /** Everything a run says that has an order, with the paths as they are in the repository. */
  const scan = async (diskOrder?: number) => {
    if (diskOrder !== undefined) restoreDisk = shuffleDisk(diskOrder)
    const warnings: string[] = []
    let initial: StreamOutdatedPackagesInitialPayload | undefined
    const packages = await new PackageDetector({ cwd: repo }).streamOutdatedPackages((event) => {
      if (event.type === 'warning') warnings.push(event.payload.message)
      if (event.type === 'initial') initial = event.payload
    })
    restoreDisk()
    const inRepo = (path: string) => relative(repo, path).replaceAll('\\', '/')
    return {
      warnings,
      declaredVersions: initial?.declaredVersions,
      packages: packages.map((pkg) => ({
        name: pkg.name,
        version: pkg.currentVersion,
        type: pkg.type,
        catalog: pkg.catalog,
        file: inRepo(pkg.packageJsonPath),
        usedBy: pkg.catalogReferencedBy?.map(inRepo),
      })),
    }
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'inup-detector-order-'))
    const data = { latestVersion: '20.0.0', allVersions: ['20.0.0', '1.0.0'] }
    mocks.startPackageVersionFetch.mockImplementation(
      collectedFetch((names, { onPackageReady }) => {
        for (const packageName of names) onPackageReady?.({ packageName, data })
      })
    )
  })

  afterEach(() => {
    restoreDisk()
    rmSync(repo, { recursive: true, force: true })
  })

  it('is the same whichever file and folder the disk has first', async () => {
    write('package.json', { name: 'root', devDependencies: { shared: '^3.0.0' } })
    write('pnpm-workspace.yaml', 'catalog:\n  entry: ^1.0.0\n')
    for (let member = 0; member < 24; member++) {
      write(`packages/${member}/package.json`, {
        name: `member-${member}`,
        [member % 3 === 0 ? 'devDependencies' : 'dependencies']: {
          shared: `^${1 + (member % 4)}.0.0`,
          [`only-${member}`]: '^1.0.0',
        },
        [member % 2 === 0 ? 'peerDependencies' : 'optionalDependencies']: { entry: 'catalog:' },
      })
    }
    for (const broken of ['b', 'a', 'c']) write(`broken/${broken}/package.json`, '{')
    for (const source of ['y', 'x']) write(`${source}/lib/package.json`, { name: source })

    const expected = await scan()

    expect(expected.packages).toHaveLength(1 + 24 + 25)
    expect(expected.warnings).toHaveLength(2)
    for (let diskOrder = 1; diskOrder <= 12; diskOrder++) {
      expect(await scan(diskOrder)).toEqual(expected)
    }
  })

  it('goes by version, then the kind of dependency, the catalog and the place in the repository', async () => {
    write('package.json', { name: 'root', devDependencies: { shared: '^10.0.0' } })
    write(
      'pnpm-workspace.yaml',
      'catalogs:\n  new: { shared: ^2.0.0 }\n  legacy: { shared: ^2.0.0 }\n'
    )
    write('packages/a/package.json', {
      dependencies: { shared: '^2.0.0' },
      peerDependencies: { shared: '^2.0.0' },
    })
    write('packages/a-b/package.json', { dependencies: { shared: '~2.0.0' } })
    write('packages/a/inner/package.json', { dependencies: { shared: '^2.0.0' } })
    write('packages/b/package.json', { devDependencies: { shared: '^2.0.0' } })
    write('packages/c/package.json', { optionalDependencies: { shared: '2.0.0-beta.1' } })
    write('packages/d/package.json', { dependencies: { shared: 'catalog:new' } })
    write('packages/e/package.json', { dependencies: { shared: 'catalog:legacy' } })
    write('packages/f/package.json', { optionalDependencies: { shared: '^2.0.0' } })

    const { packages, declaredVersions } = await scan()

    expect(packages.map((pkg) => `${pkg.version} ${pkg.type} ${pkg.catalog ?? pkg.file}`)).toEqual([
      '2.0.0-beta.1 optionalDependencies packages/c/package.json',
      '^2.0.0 dependencies packages/a/package.json',
      '^2.0.0 dependencies packages/a/inner/package.json',
      '^2.0.0 dependencies legacy',
      '^2.0.0 dependencies new',
      '^2.0.0 devDependencies packages/b/package.json',
      '^2.0.0 optionalDependencies packages/f/package.json',
      '^2.0.0 peerDependencies packages/a/package.json',
      '~2.0.0 dependencies packages/a-b/package.json',
      '^10.0.0 devDependencies package.json',
    ])
    expect(declaredVersions?.map(({ version }) => version)).toEqual([
      '2.0.0-beta.1',
      '^2.0.0',
      '~2.0.0',
      '^10.0.0',
    ])
  })

  it('names the packages of a catalog entry by their place, and the first that installs it decides its kind', async () => {
    write('package.json', { name: 'root' })
    write('pnpm-workspace.yaml', 'catalog:\n  entry: ^1.0.0\n')
    write('packages/a/package.json', { peerDependencies: { entry: 'catalog:' } })
    write('packages/b/package.json', {
      devDependencies: { entry: 'catalog:' },
      peerDependencies: { entry: 'catalog:' },
    })
    write('packages/c/package.json', { dependencies: { entry: 'catalog:' } })
    const expected = [
      {
        name: 'entry',
        version: '^1.0.0',
        type: 'devDependencies',
        catalog: 'default',
        file: 'pnpm-workspace.yaml',
        usedBy: ['a', 'b', 'c'].map((member) => `packages/${member}/package.json`),
      },
    ]

    for (let diskOrder = 1; diskOrder <= 12; diskOrder++) {
      expect((await scan(diskOrder)).packages).toEqual(expected)
    }
  })
})
