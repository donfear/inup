import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * How the picker starts: the lookups leave before anything that takes the CPU for long, which is the
 * request for a newer inup and the first screen, and a key typed before that screen is not lost.
 *
 * Real chain: `runCli` → runner → detector → picker against a registry on this machine, in a pretended
 * terminal. Only child processes and the request for a newer inup are stubbed.
 */

const mocks = vi.hoisted(() => ({ spawnSync: vi.fn(), home: '' }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})

// Not the config, nor the caches, of whoever runs the test.
vi.mock('env-paths', () => ({
  default: () => ({ config: '/nowhere/config', cache: '/nowhere/cache' }),
}))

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

import { runCli } from '../../src/cli'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { type FakeStdin, installFakeStdin } from '../helpers/fake-stdin'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { startRegistry } from '../helpers/local-registry.mjs'
import { captureStdout, type TerminalCapture } from '../helpers/terminal-capture'

const ENTER_SCREEN = '\x1b[?1049h'

describe('the start of the picker', () => {
  let root: string
  let registry: Awaited<ReturnType<typeof startRegistry>>
  let restoreNpmConfig: () => void
  let stdin: FakeStdin
  let stdout: TerminalCapture
  let printed: string[]
  /** What happened, in order. */
  let happened: string[]
  let answer: () => void
  /** Called as the first lookup is sent. */
  let onFirstLookup: () => void

  const note = (what: string) => {
    if (!happened.includes(what)) happened.push(what)
  }
  const until = (what: string) =>
    vi.waitFor(() => expect(happened).toContain(what), { timeout: 10_000, interval: 5 })
  const inOrder = (...what: string[]) => happened.filter((one) => what.includes(one))
  const start = () =>
    runCli({
      dir: root,
      exclude: '',
      ignore: '',
      maxDepth: '10',
      native: false,
      audit: false,
    })

  beforeAll(async () => {
    registry = await startRegistry({ alpha: { '1.0.0': 48, '2.0.0': 48 } })
    setEtagCacheEnabled(false)
  })

  afterAll(async () => {
    setEtagCacheEnabled(true)
    await registry.close()
  })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-start-'))
    mocks.home = root
    writeFileSync(join(root, '.npmrc'), `registry=${registry.url}\n`)
    writeFileSync(join(root, 'package-lock.json'), '{}\n')
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'root', dependencies: { alpha: '^1.0.0' } })
    )
    restoreNpmConfig = isolateNpmConfig(root)
    vi.stubEnv('CI', '')
    happened = []
    onFirstLookup = () => {}
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    registry.hold = async () => held

    const request = http.request
    vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof request>) => {
      if (!happened.includes('lookup')) onFirstLookup()
      note('lookup')
      return request(...args)
    }) as typeof request)
    vi.stubGlobal('fetch', async () => {
      note('update check')
      return new Response(JSON.stringify({ version: '999.0.0' }))
    })

    stdin = installFakeStdin()
    stdin.stdin.setRawMode.mockImplementation((raw: boolean) => {
      note(raw ? 'raw mode' : 'cooked mode')
      return stdin.stdin
    })
    stdout = captureStdout({ columns: 120, rows: 30, isTTY: true })
    vi.mocked(process.stdout.write).mockImplementation(((chunk: unknown) => {
      const text = String(chunk)
      if (text.includes(ENTER_SCREEN)) note('screen')
      if (stripVTControlCharacters(text).includes('alpha')) note('rows')
      return true
    }) as typeof process.stdout.write)
    printed = []
    vi.spyOn(console, 'log').mockImplementation((text = '') => {
      printed.push(stripVTControlCharacters(String(text)))
    })
  })

  afterEach(() => {
    answer()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    restoreNpmConfig()
    stdout.restore()
    stdin.restore()
    clearPackageCache()
    clearRegistryTargetCache()
    rmSync(root, { recursive: true, force: true })
  })

  it('sends the first lookup before it draws, and asks for a newer inup after the rows', async () => {
    const run = start()
    await until('screen')
    expect(inOrder('lookup', 'screen', 'update check')).toEqual(['lookup', 'screen'])

    answer()
    await until('update check')
    expect(inOrder('lookup', 'screen', 'rows', 'update check')).toEqual([
      'lookup',
      'screen',
      'rows',
      'update check',
    ])
    await stdin.sendKeys('q')
    await run
    expect(printed.join('\n')).toContain('Update available!')
  }, 30_000)

  it.each([
    ['q', 'q'],
    ['q after arrow keys', '\x1b[B\x1b[Bq'],
  ])(
    'obeys %s typed before the screen opens, and still says that there is a newer inup',
    async (_name, keys) => {
      onFirstLookup = () => stdin.stdin.write(keys)

      await start()

      expect(inOrder('raw mode', 'screen', 'cooked mode')).toEqual([
        'raw mode',
        'screen',
        'cooked mode',
      ])
      expect(printed.join('\n')).toContain('Nothing selected — no changes made.')
      expect(printed.join('\n')).toContain('Update available!')
    },
    30_000
  )

  it('ends with 130 on Ctrl-C typed before the screen opens, and gives the terminal back', async () => {
    onFirstLookup = () => stdin.stdin.write('\x03')
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)

    await start()

    expect(exit).toHaveBeenCalledWith(130)
    expect(inOrder('raw mode', 'screen', 'cooked mode')).toEqual([
      'raw mode',
      'screen',
      'cooked mode',
    ])
  }, 30_000)
})
