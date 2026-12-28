import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What a run leaves out must be what the user asked to leave out, and never a surprise: config
 * `exclude` patterns mean the same thing from every directory, and a package.json that can't be
 * read is named instead of passing for one with nothing to update.
 *
 * Real chain — `runCli` → config → scan → JSON report. Only the registry is stubbed.
 */

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn() }))

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

import { runCli } from '../../src/cli'

describe('what a scan leaves out', () => {
  let root: string
  let stderr: string[]

  const write = (path: string, content: unknown) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }

  /** The names `inup --json` reports as outdated when run in `dir`. */
  const reported = async (dir: string, exclude = ''): Promise<string[]> => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await runCli({
      dir: join(root, dir),
      exclude,
      ignore: '',
      maxDepth: '10',
      json: true,
      audit: false,
    })
    const report = JSON.parse(String(log.mock.calls.at(-1)?.[0]))
    log.mockRestore()
    return report.outdated.map((entry: { name: string }) => entry.name)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stderr = []
    const record = (message: unknown) => {
      stderr.push(stripVTControlCharacters(String(message)))
    }
    vi.spyOn(console, 'warn').mockImplementation(record)
    vi.spyOn(console, 'error').mockImplementation(record)
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const name of names) {
          opts.onPackageReady?.({
            packageName: name,
            data: { latestVersion: '1.5.0', allVersions: ['1.5.0', '1.0.0'] },
          })
        }
      }
    )
    root = mkdtempSync(join(tmpdir(), 'inup-scan-exclusions-'))
    write('package.json', { name: 'root', dependencies: { 'root-dep': '^1.0.0' } })
    write('packages/package.json', { name: 'packages' })
    write('packages/a/package.json', { name: 'a', dependencies: { 'a-dep': '^1.0.0' } })
    write('packages/legacy/package.json', { name: 'l', dependencies: { 'legacy-dep': '^1.0.0' } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  // The real CLI chain loads cold through dynamic imports: give a busy runner room.
  it('reads config exclude patterns from the config file, wherever inup runs', async () => {
    write('inup.config.jsonc', { exclude: ['^packages/legacy(?:/|$)'] })

    expect(await reported('.')).toEqual(['a-dep', 'root-dep'])
    expect(await reported('packages')).toEqual(['a-dep'])
  }, 20_000)

  it('still scans an excluded directory inup is run in', async () => {
    write('inup.config.jsonc', { exclude: ['packages/legacy', 'legacy/.*'] })

    expect(await reported('packages/legacy')).toEqual(['legacy-dep'])
  }, 20_000)

  // Patterns that leave nothing of a directory, whether or not they match its own path.
  it.each([
    ['^packages/legacy/.+', 'packages/legacy', ['legacy-dep', 'sub-dep']],
    ['packages/legacy/.*package.json', 'packages/legacy', ['legacy-dep', 'sub-dep']],
    ['^packages/.+', 'packages', ['a-dep', 'legacy-dep', 'sub-dep']],
    ['^packages/legacy(/sub)?$', 'packages/legacy', ['legacy-dep', 'sub-dep']],
  ])(
    'scans a directory whose whole content %s excludes, when run in it',
    async (pattern, dir, found) => {
      write('packages/legacy/sub/package.json', {
        name: 's',
        dependencies: { 'sub-dep': '^1.0.0' },
      })
      write('inup.config.jsonc', { exclude: [pattern] })

      expect(await reported(dir)).toEqual(found)
      expect(await reported('.')).not.toContain('legacy-dep')
    },
    20_000
  )

  it('still excludes a part of the directory it is run in', async () => {
    write('packages/legacy/sub/package.json', { name: 's', dependencies: { 'sub-dep': '^1.0.0' } })
    write('inup.config.jsonc', { exclude: ['^packages/legacy/sub/.+'] })

    expect(await reported('packages/legacy')).toEqual(['legacy-dep'])
    expect(await reported('packages')).toEqual(['a-dep', 'legacy-dep'])
  }, 20_000)

  it('keeps reading --exclude from the directory inup runs in', async () => {
    expect(await reported('packages', '^legacy')).toEqual(['a-dep'])
    expect(await reported('packages', '^packages/legacy')).toEqual(['a-dep', 'legacy-dep'])
  }, 20_000)

  it('names every package.json it cannot read and checks the rest', async () => {
    write('packages/a/package.json', '{"name":"a","dependencies":{"a-dep":"^1.0.0",}}')
    write('packages/list/package.json', '[]')
    write('packages/null/package.json', 'null')

    expect(await reported('.')).toEqual(['legacy-dep', 'root-dep'])

    const warning = stderr.find((line) => line.includes('could not be read'))
    expect(warning?.split('\n')).toEqual([
      '⚠️  3 package.json file(s) could not be read, so their dependencies were not checked:',
      expect.stringMatching(/^ {3}- packages\/a\/package\.json: .+ in JSON at position \d+/),
      '   - packages/list/package.json: expected a JSON object',
      '   - packages/null/package.json: expected a JSON object',
    ])
  }, 20_000)

  it('names five of many unreadable files, one line each, and counts the rest', async () => {
    // The reason quotes the file, line breaks and all.
    for (let i = 1; i <= 8; i++) write(`templates/t${i}/package.json`, '{\n"a": <%= name %>\n}')

    await reported('.')

    const warning = stderr.find((line) => line.includes('could not be read'))
    const lines = warning?.split('\n') ?? []
    expect(lines[0]).toContain('8 package.json file(s) could not be read')
    expect(lines.slice(1, 6)).toEqual(
      [1, 2, 3, 4, 5].map((i) =>
        expect.stringMatching(
          new RegExp(`^ {3}- templates/t${i}/package\\.json: .*is not valid JSON$`)
        )
      )
    )
    expect(lines.slice(6)).toEqual(['   … and 3 more'])
  }, 20_000)

  it('says nothing when every package.json reads fine', async () => {
    await reported('.')
    expect(stderr.join('\n')).not.toContain('could not be read')
  }, 20_000)
})
