import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  promises,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A repository can have a hundred thousand folders, and then walking them costs more than all the
 * rest. A run lists each one once, however many of its parts want to see what is in it.
 *
 * Real chain: `runCli`, config, members, scan, JSON report. Only the registry is stubbed.
 */

const mocks = vi.hoisted(() => ({
  fetchPackageVersions: vi.fn(),
  listed: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readdir = ((path: string, options: never) => {
    mocks.listed.push(path)
    return actual.readdir(path, options)
  }) as typeof actual.readdir
  return { ...actual, readdir }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readdirSync = ((path: string, options: never) => {
    mocks.listed.push(path)
    return actual.readdirSync(path, options)
  }) as typeof actual.readdirSync
  return { ...actual, readdirSync }
})

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

import { runCli } from '../../src/cli'

describe('the folders of a project', () => {
  let root: string

  const write = (path: string, content: unknown) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const manifest = (folder: string, name: string, dependencies = {}) =>
    write(join(folder, 'package.json'), { name, version: '1.0.0', dependencies })
  const workspace = (manager: 'npm' | 'pnpm') => {
    if (manager === 'pnpm') {
      write('pnpm-workspace.yaml', 'packages:\n  - "**"\n')
      write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
      manifest('.', 'root')
    } else {
      write('package.json', { name: 'root', workspaces: ['**'] })
      write('package-lock.json', { lockfileVersion: 3, packages: {} })
    }
    manifest('packages/a', 'a', { 'a-dep': '^1.0.0' })
    manifest('packages/b', 'b', { a: '^1.0.0', 'b-dep': '^1.0.0' })
  }
  /** Folders without a package.json, as build output has them. */
  const output = (count: number) => {
    for (let i = 0; i < count; i++) {
      mkdirSync(join(root, `target/${i}/deps`), { recursive: true })
    }
  }

  const report = async (dir: string) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    mocks.listed.length = 0
    await runCli({
      dir: join(root, dir),
      exclude: '',
      ignore: '',
      maxDepth: '10',
      json: true,
      audit: false,
    })
    const printed = JSON.parse(String(log.mock.calls.at(-1)?.[0]))
    log.mockRestore()
    return printed.outdated.map((entry: { name: string }) => entry.name).sort()
  }

  /** How often each folder of the project was listed, by its path from the root. */
  const timesListed = () => {
    const times = new Map<string, number>()
    for (const path of mocks.listed) {
      if (path !== root && !path.startsWith(root + sep)) continue
      const folder = relative(root, path).split(sep).join('/') || '.'
      times.set(folder, (times.get(folder) ?? 0) + 1)
    }
    return times
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'warn').mockImplementation((message) =>
      stripVTControlCharacters(`${message}`)
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const packageName of names) {
          const data = { latestVersion: '1.5.0', allVersions: ['1.5.0', '1.0.0'] }
          opts.onPackageReady?.({ packageName, data })
        }
      }
    )
    // By whichever of the two names a part of inup asks.
    const readdir = promises.readdir.bind(promises)
    vi.spyOn(promises, 'readdir').mockImplementation(((path: string, options: never) => {
      mocks.listed.push(path)
      return readdir(path, options)
    }) as typeof promises.readdir)
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-read-once-')))
    mkdirSync(join(root, '.git'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it.each(['npm', 'pnpm'] as const)('are each listed once in a %s workspace', async (manager) => {
    workspace(manager)
    output(30)

    // Without linkWorkspacePackages pnpm takes `a` from the registry, npm links it.
    const outdated = manager === 'pnpm' ? ['a', 'a-dep', 'b-dep'] : ['a-dep', 'b-dep']
    expect(await report('.')).toEqual(outdated)

    const times = timesListed()
    // The root, packages and its two, and target with 30 times two.
    expect(times.size).toBe(65)
    expect([...times].filter(([, count]) => count > 1)).toEqual([])
  })

  it('are each listed once when the run starts in a member', async () => {
    workspace('pnpm')
    output(30)
    mkdirSync(join(root, 'packages/a/src/deep'), { recursive: true })

    expect(await report('packages/a')).toEqual(['a-dep'])

    const times = timesListed()
    expect(times.get('packages/a/src/deep')).toBe(1)
    expect([...times].filter(([, count]) => count > 1)).toEqual([])
  })

  it('cost no real path, and no glob to match, unless they have a package.json', async () => {
    workspace('npm')
    const realpath = vi.spyOn(promises, 'realpath')
    const glob = vi.spyOn(posix, 'matchesGlob')
    const run = async () => {
      realpath.mockClear()
      glob.mockClear()
      expect(await report('.')).toEqual(['a-dep', 'b-dep'])
      return { realPaths: realpath.mock.calls.length, globs: glob.mock.calls.length }
    }

    const before = await run()
    output(30)

    expect(await run()).toEqual(before)
  })

  // Such a folder can be entered, and its package.json read by that path. Windows and root can list
  // it all the same.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['npm', []],
    ['pnpm', [expect.stringContaining('packages/a is 1.0.0')]],
  ] as const)(
    "keep a member in a folder that can't be listed, in a %s workspace",
    async (manager, warnings) => {
      workspace(manager)
      if (manager === 'pnpm') {
        write('pnpm-workspace.yaml', 'packages:\n  - "**"\nlinkWorkspacePackages: true\n')
      }
      const member = join(root, 'packages/a')
      chmodSync(member, 0o111)

      try {
        // `a` is not the one of the registry. What it depends on itself goes unchecked.
        expect(await report('.')).toEqual(['b-dep'])
      } finally {
        chmodSync(member, 0o755)
      }

      expect(mocks.fetchPackageVersions.mock.calls.flatMap(([names]) => names)).toEqual(['b-dep'])
      const unopened = expect.stringContaining(
        '1 folder(s) could not be opened, so packages in them were not checked'
      )
      expect(vi.mocked(console.warn).mock.calls.map(String)).toEqual([unopened, ...warnings])
    }
  )
})
