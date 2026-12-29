import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `--apply` on a pnpm workspace changes the version text in pnpm-workspace.yaml and not one byte
 * more, for every catalog pnpm can resolve, including names YAML reads as numbers.
 *
 * Real chain — `runCli` → scan → `HeadlessRunner` → `PackageUpgrader` write — over a temp project.
 * Only the registry and the package-manager install are stubbed.
 */

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn(), spawnSync: vi.fn() }))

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

const WORKSPACE = `# workspace
packages:
    - "packages/*"   # members

catalogs:
    # the React 18 line
    18:
        react: ^18.0.0
    legacy:
        lodash:   '^4.17.0'   # keep quotes
onlyBuiltDependencies: [esbuild, "@swc/core", a-very-long-package-name-number-one, a-very-long-package-name-number-two]
`

const REGISTRY: Record<string, { latestVersion: string; allVersions: string[] }> = {
  react: { latestVersion: '18.3.1', allVersions: ['18.3.1', '18.0.0'] },
  lodash: { latestVersion: '4.17.21', allVersions: ['4.17.21', '4.17.0'] },
}

describe('--apply edits pnpm-workspace.yaml in place', () => {
  let projectDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.spawnSync.mockReturnValue({ status: 0, signal: null })
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const name of names) {
          opts.onPackageReady?.({ packageName: name, data: REGISTRY[name] })
        }
      }
    )
    projectDir = mkdtempSync(join(tmpdir(), 'inup-catalog-in-place-'))
    mkdirSync(join(projectDir, 'packages', 'a'), { recursive: true })
    writeFileSync(join(projectDir, 'pnpm-lock.yaml'), '')
    writeFileSync(join(projectDir, 'pnpm-workspace.yaml'), WORKSPACE)
    writeFileSync(join(projectDir, 'package.json'), '{"name":"root","private":true}\n')
    writeFileSync(
      join(projectDir, 'packages', 'a', 'package.json'),
      '{"name":"a","dependencies":{"react":"catalog:18","lodash":"catalog:legacy"}}\n'
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(projectDir, { recursive: true, force: true })
  })

  // The real CLI chain loads cold through dynamic imports: give a busy runner room.
  it('changes only the version text', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli({
      dir: projectDir,
      exclude: '',
      ignore: '',
      maxDepth: '10',
      apply: true,
      audit: false,
    })

    expect(readFileSync(join(projectDir, 'pnpm-workspace.yaml'), 'utf8')).toBe(
      WORKSPACE.replace('^18.0.0', '^18.3.1').replace("'^4.17.0'", "'^4.17.21'")
    )
    expect(mocks.spawnSync).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('leaves a file alone that somebody is in the middle of editing', async () => {
    const path = join(projectDir, 'pnpm-workspace.yaml')
    const halfEdited = WORKSPACE.replace('    legacy:', '      legacy:')
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        writeFileSync(path, halfEdited)
        for (const name of names) {
          opts.onPackageReady?.({ packageName: name, data: REGISTRY[name] })
        }
      }
    )
    const errors: string[] = []
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation((message) => errors.push(String(message)))
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`)
    })

    await expect(
      runCli({
        dir: projectDir,
        exclude: '',
        ignore: '',
        maxDepth: '10',
        apply: true,
        audit: false,
      })
    ).rejects.toThrow('process.exit(2)')

    expect(readFileSync(path, 'utf8')).toBe(halfEdited)
    expect(errors.join('\n')).toMatch(/line \d+ is not valid YAML/)
    expect(mocks.spawnSync).not.toHaveBeenCalled()
  }, 20_000)
})
