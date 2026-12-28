import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Below 1.0.0 a new 0.y, or a new 0.0.z, is a breaking version. Every way to run inup has to agree on
 * that, whatever stands before the version: a script that upgrades "in range" would otherwise take
 * what the report calls breaking. The real CLI, with only the registry, GitHub and the install stubbed.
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
import { PackageDetector } from '../../src/features/upgrade'

const VERSIONS: Record<string, string[]> = {
  'zero-y': ['0.9.0', '0.3.0', '0.2.9', '0.2.3'],
  'zero-z': ['0.0.5', '0.0.4', '0.0.3'],
}

describe('versions below 1.0.0', () => {
  let root: string
  const originalExitCode = process.exitCode

  const inup = async (...args: string[]): Promise<string> => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const option of program.options) {
      program.setOptionValue(option.attributeName(), option.defaultValue)
    }
    await program.parseAsync([...args, '--dir', root, '--no-audit', '--no-native'], {
      from: 'user',
    })
    const printed = stripVTControlCharacters(log.mock.calls.join('\n'))
    log.mockRestore()
    return printed
  }
  const declare = (dependencies: Record<string, string>) =>
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({ dependencies }, null, 2)}\n`)
  const declared = () => JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).dependencies

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }))
    mocks.spawnSync.mockReturnValue({ status: 0 })
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const name of names) {
          const [latestVersion, ...older] = VERSIONS[name]
          const data = { latestVersion, allVersions: [latestVersion, ...older] }
          opts.onPackageReady?.({ packageName: name, data })
        }
      }
    )
    root = mkdtempSync(join(tmpdir(), 'inup-below-one-'))
    writeFileSync(join(root, 'package-lock.json'), '{}\n')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  it.each(['', '=', '>=', '^'])(
    'mean the same in every kind of run: "%s0.2.3"',
    async (operator) => {
      const before = { 'zero-y': `${operator}0.2.3`, 'zero-z': `${operator}0.0.3` }
      declare(before)

      const { outdated } = JSON.parse(await inup('--json'))
      const seen = outdated.map((entry: Record<string, unknown>) => [
        entry.name,
        entry.range,
        entry.latest,
        entry.hasMajorUpdate,
      ])
      expect(seen).toEqual([
        ['zero-y', '0.2.9', '0.9.0', true],
        ['zero-z', `${operator}0.0.3`, '0.0.5', true],
      ])

      // What the picker's range and latest columns show.
      const packages = await new PackageDetector({ cwd: root }).streamOutdatedPackages(() => {})
      expect(packages.map((pkg) => [pkg.hasRangeUpdate, pkg.hasMajorUpdate])).toEqual([
        [true, true],
        [false, true],
      ])

      const check = await inup('--check')
      expect(process.exitCode).toBe(1)
      expect(check).toContain(`zero-y  ${operator}0.2.3 → 0.9.0  [dependencies] (major)`)
      expect(check).toContain(`zero-z  ${operator}0.0.3 → 0.0.5  [dependencies] (major)`)

      const agent = await inup('zero-y', 'zero-z', '--agent', '--changelog')
      expect(agent).toContain(`- zero-y ${operator}0.2.3 → 0.2.9, breaking 0.9.0\n`)
      expect(agent).toContain(`## Breaking updates\n\n- zero-z ${operator}0.0.3 → 0.0.5\n`)
      // The release notes count from the same rule.
      expect(agent).toContain('Breaking versions on the way: 0.3.0, 0.9.0.')
      expect(agent).toContain('Breaking versions on the way: 0.0.4, 0.0.5.')

      const applied = { 'zero-y': `${operator}0.2.9`, 'zero-z': `${operator}0.0.3` }
      for (const target of ['minor', 'patch']) {
        declare(before)
        await inup('--apply', '--target', target)
        expect(declared()).toEqual(applied)
        // The second run finds nothing left to do.
        mocks.spawnSync.mockClear()
        await inup('--apply', '--target', target)
        expect(declared()).toEqual(applied)
        expect(mocks.spawnSync).not.toHaveBeenCalled()
      }

      await inup('--apply', '--target', 'latest')
      expect(declared()).toEqual({ 'zero-y': `${operator}0.9.0`, 'zero-z': `${operator}0.0.5` })
    },
    60_000
  )

  it('stay where --save-exact put them, however often it runs', async () => {
    declare({ 'zero-y': '^0.2.3' })
    await inup('--apply', '--save-exact')
    expect(declared()).toEqual({ 'zero-y': '0.2.9' })
    await inup('--apply', '--save-exact')
    expect(declared()).toEqual({ 'zero-y': '0.2.9' })
  }, 30_000)

  it.each(['', '=', '>=', '^', '~'])(
    'are held by ignoreMajor: "%s0.2.3"',
    async (operator) => {
      writeFileSync(join(root, 'inup.config.json'), '{ "ignoreMajor": ["zero-*"] }')
      const before = { 'zero-y': `${operator}0.2.3`, 'zero-z': `${operator}0.0.3` }

      for (const target of ['minor', 'patch', 'latest']) {
        declare(before)
        const agent = await inup('--apply', '--target', target, '--agent')
        expect(declared()).toEqual({ ...before, 'zero-y': `${operator}0.2.9` })
        expect(agent).not.toContain('Breaking updates')
      }
    },
    60_000
  )

  it('are held by ignoreMajor in a pnpm catalog as well', async () => {
    rmSync(join(root, 'package-lock.json'))
    writeFileSync(join(root, 'pnpm-lock.yaml'), '')
    writeFileSync(join(root, 'inup.config.json'), '{ "ignoreMajor": ["zero-*"] }')
    const catalog = (version: string) =>
      `catalog:\n  zero-y: ${version} # pinned\n  zero-z: ~0.0.3\n`
    writeFileSync(join(root, 'pnpm-workspace.yaml'), catalog('0.2.3'))
    declare({ 'zero-y': 'catalog:', 'zero-z': 'catalog:' })

    await inup('--apply', '--target', 'latest')

    expect(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf-8')).toBe(catalog('0.2.9'))
  }, 30_000)
})
