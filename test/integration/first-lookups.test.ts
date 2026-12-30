import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * How many lookups a first run has out at once before the first answer is in. A scripted run that
 * only asks npm's public registry has many: it shows nothing before it has them all. Another
 * registry may limit how often it is asked, and in the picker the first rows would come later.
 */

const mocks = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const settings = mkdtempSync(join(tmpdir(), 'inup-first-settings-'))
  return { home: '', settings, request: vi.fn() }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})
vi.mock('env-paths', () => ({
  default: () => ({ config: join(mocks.settings, 'config'), cache: join(mocks.settings, 'cache') }),
}))
vi.mock('../../src/shared/registry/version-checker', () => ({
  checkForUpdateAsync: async () => null,
}))
vi.mock('../../src/shared/http/http-request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/http/http-request')>()),
  httpRequest: mocks.request,
}))

import { runCli } from '../../src/cli'
import { setEtagCacheRoot } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { type FakeStdin, installFakeStdin } from '../helpers/fake-stdin'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { captureStdout } from '../helpers/terminal-capture'

const PUBLIC = 'https://registry.npmjs.org'
const PRIVATE = 'https://npm.example.test'

const named = (count: number, prefix = 'package-') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`)

describe('the lookups of a first run', () => {
  let root: string
  let restoreNpmConfig: () => void
  const originalExitCode = process.exitCode

  /** Where each request went, in the order they were sent. */
  let asked: string[]
  /** How many were out when the first one was answered. */
  let atStart: number
  /** The first requests that many get a 429. */
  let refusals: number
  let report: string

  beforeEach(() => {
    // Nothing is remembered from one run to the next: every one of them is a first run.
    rmSync(mocks.settings, { recursive: true, force: true })
    root = mkdtempSync(join(tmpdir(), 'inup-first-lookups-'))
    mocks.home = join(root, 'home')
    mkdirSync(mocks.home)
    mkdirSync(join(root, 'project'))
    restoreNpmConfig = isolateNpmConfig(root)
    setEtagCacheRoot(join(root, 'cache'))
    clearPackageCache()
    clearRegistryTargetCache()
    asked = []
    atStart = 0
    refusals = 0
    report = ''
    let answering: Promise<void> | undefined
    mocks.request.mockImplementation(async (origin: string) => {
      const nth = asked.push(origin)
      // Everything that can go out without an answer has gone out by then.
      answering ??= new Promise<void>((resolve) =>
        setTimeout(() => {
          atStart = asked.length
          resolve()
        }, 100)
      )
      await answering
      const refused = nth <= refusals
      const body = Buffer.from(
        JSON.stringify({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.0.0': {}, '1.1.0': {} } })
      )
      return {
        statusCode: refused ? 429 : 200,
        headers: refused ? { 'retry-after': '0' } : {},
        body: {
          dump: async () => {},
          destroy: () => {},
          async *[Symbol.asyncIterator]() {
            yield body
          },
        },
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}'))
    )
    vi.spyOn(console, 'log').mockImplementation((text) => {
      report += String(text)
    })
    for (const stream of ['error', 'warn'] as const) {
      vi.spyOn(console, stream).mockImplementation(() => {})
    }
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      report += String(text)
      return true
    })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    restoreNpmConfig()
    setEtagCacheRoot(null)
    rmSync(root, { recursive: true, force: true })
    rmSync(mocks.settings, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  function project(names: string[], npmrc?: string) {
    const dir = join(root, 'project')
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'app',
        dependencies: Object.fromEntries(names.map((name) => [name, '^1.0.0'])),
      })
    )
    writeFileSync(join(dir, 'package-lock.json'), '{}\n')
    if (npmrc) writeFileSync(join(dir, '.npmrc'), `${npmrc}\n`)
    process.exitCode = 0
    return { exclude: '', ignore: '', maxDepth: '10', native: false, dir }
  }

  async function run(names: string[], npmrc?: string) {
    await runCli({ ...project(names, npmrc), json: true })
    return JSON.parse(report) as { outdated: unknown[]; failed: unknown[] }
  }

  it('are 8 at once for npm’s public registry', async () => {
    const result = await run(named(40))

    expect(atStart).toBe(8)
    expect(result.outdated).toHaveLength(40)
  })

  it('are 4 at once in the picker, which shows rows as the answers come in', async () => {
    vi.stubEnv('CI', '')
    const stdin: FakeStdin = installFakeStdin()
    const stdout = captureStdout({ columns: 120, rows: 30, isTTY: true })
    try {
      const picker = runCli(project(named(40)))
      await vi.waitFor(() => expect(atStart).toBeGreaterThan(0), { timeout: 10_000 })
      await stdin.sendKeys('q')
      await picker

      expect(atStart).toBe(4)
    } finally {
      stdout.restore()
      stdin.restore()
    }
  })

  it('are 4 at once for another registry', async () => {
    await run(named(40), `registry=${PRIVATE}/`)

    expect(atStart).toBe(4)
    expect(new Set(asked)).toEqual(new Set([PRIVATE]))
  })

  it('are 4 at once when one scope has a registry of its own', async () => {
    await run([...named(39), '@acme/one'], `@acme:registry=${PRIVATE}/`)

    expect(atStart).toBe(4)
    expect(new Set(asked)).toEqual(new Set([PUBLIC, PRIVATE]))
  })

  it('are 4 at once when the npm config names another registry that no package here has', async () => {
    // A package that is found later could be its first: what the config names decides.
    await run(named(40), `@acme:registry=${PRIVATE}/`)

    expect(atStart).toBe(4)
  })

  it('are 8 at once when the npm config names npm’s own registry', async () => {
    await run(named(40), `registry=${PUBLIC}/`)

    expect(atStart).toBe(8)
  })

  it('lose no package when the registry refuses all of the first ones', async () => {
    refusals = 8
    const result = await run(named(40))

    expect(atStart).toBe(8)
    expect(result.outdated).toHaveLength(40)
    expect(result.failed ?? []).toEqual([])
    expect(asked).toHaveLength(48)
  })
})
