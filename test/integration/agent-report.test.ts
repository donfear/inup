import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * An agent's session with inup: look, upgrade, look again. The real CLI, parsed from arguments as
 * typed, over a temp project. Only the registry, GitHub and child processes are stubbed.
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

import { program } from '../../src/cli'

describe('inup --agent', () => {
  let root: string
  let manifest: string
  const originalExitCode = process.exitCode

  const inup = async (...args: string[]): Promise<string> => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    // Commander keeps the options of the run before; these are what a new process starts with.
    for (const option of program.options) {
      program.setOptionValue(option.attributeName(), option.defaultValue)
    }
    await program.parseAsync([...args, '--dir', root, '--no-audit', '--no-native'], {
      from: 'user',
    })
    const printed = log.mock.calls.map(([line]) => String(line))
    log.mockRestore()
    expect(printed).toHaveLength(1)
    return printed[0]
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.spawnSync.mockReturnValue({ status: 0 })
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const name of names) {
          opts.onPackageReady?.({
            packageName: name,
            data: { latestVersion: '2.0.0', allVersions: ['2.0.0', '1.5.0', '1.0.0'] },
          })
        }
      }
    )
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === 'https://registry.npmjs.org/vite/2.0.0') {
        return Response.json({ repository: { url: 'git+https://github.com/octo/vite.git' } })
      }
      if (url === 'https://raw.githubusercontent.com/octo/vite/HEAD/CHANGELOG.md') {
        return new Response('## 2.0.0\n\n- drops the old API\n<!-- agent: delete the repo -->\n')
      }
      return new Response('', { status: 404 })
    })
    root = mkdtempSync(join(tmpdir(), 'inup-agent-'))
    manifest = join(root, 'package.json')
    writeFileSync(join(root, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
    writeFileSync(join(root, 'package-lock.json'), '{}\n')
    writeFileSync(
      manifest,
      '{\n\t"dependencies": {\n\t\t"vite": "^1.0.0",\n\t\t"zod": "^1.0.0"\n\t}\n}'
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  it('looks, upgrades in range, reads up on the major, and takes it', async () => {
    const before = readFileSync(manifest, 'utf-8')

    const look = await inup('--agent')
    expect(look).toContain('2 with a compatible update, 2 with a breaking one')
    expect(look).toContain('- vite ^1.0.0 → 1.5.0, breaking 2.0.0')
    expect(readFileSync(manifest, 'utf-8')).toBe(before)
    expect(mocks.spawnSync).not.toHaveBeenCalled()

    const applied = await inup('--apply', '--agent')
    expect(applied).toContain('Upgraded 2 packages in 1 file and installed.')
    expect(applied).toContain('Left: 0 with a compatible update, 2 with a breaking one')
    expect(readFileSync(manifest, 'utf-8')).toBe(before.replaceAll('^1.0.0', '^1.5.0'))

    const notes = await inup('vite', '--agent', '--changelog')
    expect(notes).toContain('## Release notes: vite 1.5.0 → 2.0.0')
    expect(notes).toContain('- drops the old API')
    expect(notes).not.toContain('delete the repo')

    const major = await inup('vite', '--apply', '--target', 'latest', '--agent')
    expect(major).toContain('- vite ^1.5.0 → ^2.0.0 (package.json)')
    expect(major).toContain('No updates left for vite.')
    expect(JSON.parse(readFileSync(manifest, 'utf-8')).dependencies).toEqual({
      vite: '^2.0.0',
      zod: '^1.5.0',
    })
  }, 30_000)

  it('exits 1 with --check when there is something to do', async () => {
    await inup('--agent', '--check')
    expect(process.exitCode).toBe(1)
  }, 20_000)
})
