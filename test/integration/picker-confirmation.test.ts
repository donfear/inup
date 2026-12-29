import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The confirmation is the last thing people read before files change. What it lists has to be what is
 * written, for every row of the list, and while packages load it has to say what is missing.
 *
 * Real chain: runner → detector → picker → confirmation → upgrader, in a pretended terminal. Only the
 * registry and the install are stubbed.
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

vi.mock('../../src/shared/config/user-config', () => ({
  configManager: {
    getTheme: vi.fn(() => null),
    setTheme: vi.fn(),
    getFilters: vi.fn(() => null),
    setFilters: vi.fn(),
    getNetworkProfile: vi.fn(() => null),
    setNetworkProfile: vi.fn(),
  },
}))

import { UpgradeRunner } from '../../src/app/upgrade-runner'
import { type FakeStdin, installFakeStdin } from '../helpers/fake-stdin'
import { captureStdout, type TerminalCapture } from '../helpers/terminal-capture'

const VERSIONS: Record<string, string[]> = {
  react: ['19.0.0', '18.3.1', '18.0.0', '17.0.9', '17.0.2'],
  lodash: ['4.17.21', '4.17.0'],
  zod: ['4.0.0', '3.9.0', '3.0.0'],
}

const [DOWN, RIGHT] = ['\x1b[B', '\x1b[C']

describe('the confirmation', () => {
  let root: string
  let stdin: FakeStdin
  let stdout: TerminalCapture
  let printed: string[]
  /** Packages whose lookup waits until `answer` is called. */
  let slow: string[]
  let answer: Record<string, () => void>

  const file = (path: string) => join(root, path)
  const write = (path: string, body: unknown) =>
    writeFileSync(file(path), typeof body === 'string' ? body : JSON.stringify(body))
  const dependenciesOf = (path: string) => JSON.parse(readFileSync(file(path), 'utf8'))

  const until = (text: string) =>
    vi.waitFor(() => expect(printed.join('\n')).toContain(text), { timeout: 10_000 })
  /** The packages of the confirmation shown last, and the lines below them. */
  const asked = () => {
    const lines = printed.findLast((text) => text.includes('Ready to upgrade'))?.split('\n') ?? []
    return lines.slice(
      2,
      lines.findIndex((line) => line.startsWith('Press Enter'))
    )
  }
  const loaded = (count: number) =>
    vi.waitFor(
      () =>
        expect(stripVTControlCharacters(stdout.output())).toContain(
          `Showing all ${count} packages`
        ),
      { timeout: 10_000 }
    )

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-confirmation-'))
    write('.npmrc', 'registry=https://registry.npmjs.org/\n')
    answer = {}
    mocks.spawnSync.mockReset().mockReturnValue({ status: 0, signal: null })
    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        await Promise.all(
          names.map(async (packageName) => {
            if (slow.includes(packageName)) {
              await new Promise<void>((resolve) => {
                answer[packageName] = resolve
              })
            }
            const allVersions = VERSIONS[packageName]
            opts.onPackageReady?.({
              packageName,
              data: { latestVersion: allVersions[0], allVersions },
            })
          })
        )
      }
    )
    slow = []
    stdin = installFakeStdin()
    stdout = captureStdout({ columns: 120, rows: 30, isTTY: true })
    printed = []
    vi.spyOn(console, 'log').mockImplementation((text = '') => {
      printed.push(stripVTControlCharacters(String(text)))
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    stdout.restore()
    stdin.restore()
    rmSync(root, { recursive: true, force: true })
  })

  it('names every version that is written, in a manifest or in a catalog', async () => {
    mkdirSync(file('packages/a'), { recursive: true })
    write('pnpm-lock.yaml', '')
    write('package.json', {
      name: 'root',
      dependencies: { react: '^17.0.2' },
      peerDependencies: { react: '^17.0.2' },
    })
    write('packages/a/package.json', { name: 'a', dependencies: { react: 'catalog:' } })
    write('pnpm-workspace.yaml', 'packages: [packages/*]\ncatalog:\n  react: ^18.0.0\n')

    const run = new UpgradeRunner({ cwd: root, audit: false }).run()
    await loaded(3)
    // The rows of one package come in the order of the files: the root's two, then the catalog's.
    await stdin.sendKeys(` ${DOWN}${RIGHT}${RIGHT}${DOWN} \r`)
    await until('Ready to upgrade 1 package(s)')
    const lines = asked()
    await stdin.sendKeys('y')
    await run

    expect(lines.sort()).toEqual([
      '  • react ^17.0.2 → ^17.0.9 (range)',
      '  • react ^17.0.2 → ^19.0.0 (latest, major, peer)',
      '  • react ^18.0.0 → ^18.3.1 (range, catalog)',
    ])
    expect(printed.join('\n')).toContain('1 package.json file(s) will be modified')
    expect(printed.join('\n')).toContain('1 pnpm-workspace.yaml file(s) will be modified')
    expect(dependenciesOf('package.json')).toEqual({
      name: 'root',
      dependencies: { react: '^17.0.9' },
      peerDependencies: { react: '^19.0.0' },
    })
    expect(readFileSync(file('pnpm-workspace.yaml'), 'utf8')).toContain('react: ^18.3.1')
  }, 30_000)

  it('says what was still loading, and after N m has selected that too', async () => {
    slow = ['zod']
    write('package-lock.json', '{}\n')
    const dependencies = { lodash: '^4.17.0', react: '^18.0.0', zod: '^3.0.0' }
    // Two rows for one package: what is missing is counted in packages, not in rows.
    const peerDependencies = { lodash: '^4.17.0' }
    write('package.json', { name: 'root', dependencies, peerDependencies })

    const run = new UpgradeRunner({ cwd: root, audit: false }).run()
    await loaded(3)
    await stdin.sendKeys('m\r')
    await until('Ready to upgrade 2 package(s)')
    expect(asked()).toEqual([
      '  • lodash → ^4.17.21 (range)',
      '  • react → ^18.3.1 (range)',
      '',
      'Not included: 1 of 3 packages, still loading when you pressed Enter. N goes back to the list.',
    ])

    // The last one arrives while the question is open.
    answer.zod()
    await new Promise((resolve) => setTimeout(resolve, 20))
    stdout.clear()
    await stdin.sendKeys('n')
    await loaded(4)
    await stdin.sendKeys('\r')
    await until('Ready to upgrade 3 package(s)')
    expect(asked()).toEqual([
      '  • lodash → ^4.17.21 (range)',
      '  • react → ^18.3.1 (range)',
      '  • zod → ^3.9.0 (range)',
    ])
    await stdin.sendKeys('y')
    await run

    expect(dependenciesOf('package.json').dependencies).toEqual({
      lodash: '^4.17.21',
      react: '^18.3.1',
      zod: '^3.9.0',
    })
  }, 30_000)

  it('goes on filling the list after N, without waiting for a key', async () => {
    slow = ['zod']
    write('package-lock.json', '{}\n')
    write('package.json', { name: 'root', dependencies: { lodash: '^4.17.0', zod: '^3.0.0' } })

    const run = new UpgradeRunner({ cwd: root, audit: false }).run()
    await loaded(1)
    await stdin.sendKeys(' \r')
    await until('Ready to upgrade 1 package(s)')
    stdout.clear()
    await stdin.sendKeys('n')
    await loaded(1)

    // Without an audit, nothing but the lookups themselves can draw the list again.
    answer.zod()
    await loaded(2)
    await stdin.sendKeys('q')
    await run
  }, 30_000)
})
