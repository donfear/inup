import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `--apply` changes the version text in a package.json and not one byte more, however the file is
 * laid out.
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

const ROOT = `{
  "name": "root",
  "private": true,
  "workspaces": ["packages/*"],
  "engines": { "node": ">=20" },
  "config": { "ports": { "web": 1.0, "20": "b", "10": "a" }, "path": "a\\/b" },
  "devDependencies": { "lodash": "^4.17.0" }
}
`
const MEMBER = `{\r\n\t"name": "a",\r\n\t"dependencies": { "react": "^18.0.0", "lodash": "~4.17.0" },\r\n\t"files": ["dist", "src"]\r\n}`

const REGISTRY: Record<string, { latestVersion: string; allVersions: string[] }> = {
  react: { latestVersion: '18.3.1', allVersions: ['18.3.1', '18.0.0'] },
  lodash: { latestVersion: '4.17.21', allVersions: ['4.17.21', '4.17.0'] },
}

describe('--apply edits package.json in place', () => {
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
    projectDir = mkdtempSync(join(tmpdir(), 'inup-manifest-in-place-'))
    mkdirSync(join(projectDir, 'packages', 'a'), { recursive: true })
    writeFileSync(join(projectDir, 'package-lock.json'), '{}\n')
    writeFileSync(join(projectDir, 'package.json'), ROOT)
    writeFileSync(join(projectDir, 'packages', 'a', 'package.json'), MEMBER)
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

    expect(readFileSync(join(projectDir, 'package.json'), 'utf8')).toBe(
      ROOT.replace('^4.17.0', '^4.17.21')
    )
    expect(readFileSync(join(projectDir, 'packages', 'a', 'package.json'), 'utf8')).toBe(
      MEMBER.replace('^18.0.0', '^18.3.1').replace('~4.17.0', '~4.17.21')
    )
    expect(mocks.spawnSync).toHaveBeenCalledTimes(1)
  }, 20_000)
})
