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
  const write = (dependencies: Record<string, string>) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', dependencies }))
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
    write({ alpha: '^1.0.0' })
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

  it.each([
    ['there is something to pick', '^1.0.0', 'Nothing selected'],
    ['the run ends by itself', '^2.0.0', 'Everything is up to date'],
  ])(
    'sends the first lookup, draws, and then asks for a newer inup, when %s',
    async (_name, range, last) => {
      write({ alpha: range })
      const run = start()
      await until('screen')
      // The turn after the screen. No answer is in yet: the request travels beside the lookups.
      for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve))
      expect(inOrder('lookup', 'screen', 'update check')).toEqual([
        'lookup',
        'screen',
        'update check',
      ])

      answer()
      if (range === '^1.0.0') {
        await until('rows')
        await stdin.sendKeys('q')
      }
      await run
      expect(printed.join('\n')).toContain(last)
      expect(printed.join('\n')).toContain('Update available!')
    },
    30_000
  )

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

  it('obeys Ctrl-C typed before a picker that closes by itself at once', async () => {
    // Nothing to look up: the scan is over before the screen opens.
    write({})
    let typed = false
    stdin.stdin.setRawMode.mockImplementation((raw: boolean) => {
      if (raw && !typed) typed = stdin.stdin.write('\x03') || true
      return stdin.stdin
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    answer()

    await start()

    expect(exit).toHaveBeenCalledWith(130)
  }, 30_000)

  it('says what to use instead where the terminal refuses raw mode', async () => {
    // As Node does it: an error on the stream, which nobody listens to yet.
    stdin.stdin.setRawMode.mockImplementation(() => {
      stdin.stdin.emit('error', new Error('setRawMode EIO'))
      return stdin.stdin
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    answer()

    await start()

    expect(String(errors.mock.calls.at(-1))).toContain(
      'The package picker needs an interactive terminal (setRawMode EIO). Use --json or --check'
    )
    expect(exit).toHaveBeenCalledWith(2)
  }, 30_000)
})
