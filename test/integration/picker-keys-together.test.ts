import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Keys that arrive in one read, as a held arrow key over a slow connection sends them: the picker
 * draws them as one frame, and every one of them still counts.
 *
 * Real chain: `runCli` → runner → detector → picker → confirmation → upgrader against a registry on
 * this machine, in a pretended terminal. Only child processes and the request for a newer inup are
 * stubbed.
 */

const mocks = vi.hoisted(() => ({ spawnSync: vi.fn(), home: '' }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})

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

const DOWN = '\x1b[B'
const NAMES = Array.from({ length: 80 }, (_, i) => `pkg-${String(i).padStart(2, '0')}`)

describe('keys that arrive together', () => {
  let root: string
  let registry: Awaited<ReturnType<typeof startRegistry>>
  let restoreNpmConfig: () => void
  let stdin: FakeStdin
  let stdout: TerminalCapture
  let printed: string[]

  const manifest = (ranges: Record<string, string> = {}) =>
    `{\n    "name": "root",\n    "dependencies": {\n${NAMES.map(
      (name) => `        "${name}": "${ranges[name] ?? '^1.0.0'}"`
    ).join(',\n')}\n    }\n}\n`

  beforeAll(async () => {
    registry = await startRegistry(
      Object.fromEntries(NAMES.map((name) => [name, { '1.0.0': 48, '1.1.0': 48 }]))
    )
    setEtagCacheEnabled(false)
  })

  afterAll(async () => {
    setEtagCacheEnabled(true)
    await registry.close()
  })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-keys-'))
    mocks.home = root
    writeFileSync(join(root, '.npmrc'), `registry=${registry.url}\n`)
    writeFileSync(join(root, 'package-lock.json'), '{}\n')
    writeFileSync(join(root, 'package.json'), manifest())
    restoreNpmConfig = isolateNpmConfig(root)
    vi.stubEnv('CI', '')
    mocks.spawnSync.mockReturnValue({ status: 0 })
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ version: '0.0.0' })))
    stdin = installFakeStdin()
    stdout = captureStdout({ columns: 120, rows: 40, isTTY: true })
    printed = []
    vi.spyOn(console, 'log').mockImplementation((text = '') => {
      printed.push(stripVTControlCharacters(String(text)))
    })
  })

  afterEach(() => {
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

  it('draws 60 arrows as one frame and writes the two packages picked behind them', async () => {
    const run = runCli({
      dir: root,
      exclude: '',
      ignore: '',
      maxDepth: '10',
      native: false,
      audit: false,
    })
    const shows = (text: string) =>
      vi.waitFor(() => expect(stripVTControlCharacters(stdout.output())).toContain(text), {
        timeout: 10_000,
      })
    await shows('Showing 1-33 of 80 packages')
    stdout.clear()

    stdin.stdin.write(`${DOWN.repeat(60)} ${DOWN} `)
    await new Promise((resolve) => setImmediate(resolve))

    expect(stdout.writes.filter((text) => text.startsWith('\x1b[?2026h'))).toHaveLength(1)
    expect(Buffer.byteLength(stdout.output())).toBeLessThan(60_000)

    stdin.stdin.write('\r')
    await vi.waitFor(() => expect(printed.join('\n')).toContain('Ready to upgrade'))
    await stdin.sendKeys('y')
    await run

    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
      manifest({ 'pkg-60': '^1.1.0', 'pkg-61': '^1.1.0' })
    )
  }, 30_000)
})
