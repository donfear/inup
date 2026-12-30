import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * How many lookups a repeated run has out at once. Its answers are "not changed", a few hundred
 * bytes each, which come in unevenly and say nothing about how much the line can carry. At npm's
 * public registry it goes up to 24 on them. Another registry may limit how often it is asked.
 */

const mocks = await vi.hoisted(async () => {
  // Made before the imports: where the config is, is asked while they load.
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  return { root: mkdtempSync(join(tmpdir(), 'inup-repeated-')), request: vi.fn() }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => `${mocks.root}/home` }
})
vi.mock('env-paths', () => ({
  default: () => ({ config: `${mocks.root}/config`, cache: `${mocks.root}/cache` }),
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
import { clearPackageCache, fetchPackageVersions } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'

const PACKAGES = 600
const PRIVATE = 'https://npm.example.test/'

/** The same uneven answer times every time: between 20 and 60 ms. */
function unevenTimes() {
  let seed = 62
  return () => {
    seed = (seed * 48_271) % 2_147_483_647
    return 20 + (seed % 41)
  }
}

describe('the lookups of a repeated run', () => {
  let root: string
  let restoreNpmConfig: () => void
  const originalExitCode = process.exitCode

  /** How many lookups were out, each time one more went out. */
  let outAtEach: number[]
  let report: string

  beforeEach(() => {
    // A run here learns a limit: the next test must not find it.
    rmSync(mocks.root, { recursive: true, force: true })
    mkdirSync(mocks.root)
    root = mkdtempSync(join(mocks.root, 'run-'))
    mkdirSync(join(mocks.root, 'config'), { recursive: true })
    mkdirSync(join(root, 'project'))
    restoreNpmConfig = isolateNpmConfig(root)
    setEtagCacheRoot(join(root, 'cache'))
    clearPackageCache()
    clearRegistryTargetCache()
    outAtEach = []
    let out = 0
    const nextTime = unevenTimes()
    mocks.request.mockImplementation(
      async (_origin: string, options: { headers?: Record<string, string> }) => {
        outAtEach.push(++out)
        await new Promise((resolve) => setTimeout(resolve, nextTime()))
        out--
        const known = options.headers?.['if-none-match'] !== undefined
        const body = Buffer.from(
          known
            ? ''
            : JSON.stringify({
                'dist-tags': { latest: '1.1.0' },
                versions: { '1.0.0': {}, '1.1.0': {} },
              })
        )
        return {
          statusCode: known ? 304 : 200,
          headers: known ? {} : { etag: '"first"' },
          body: {
            dump: async () => {},
            destroy: () => {},
            async *[Symbol.asyncIterator]() {
              yield body
            },
          },
        }
      }
    )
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
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    restoreNpmConfig()
    setEtagCacheRoot(null)
    rmSync(mocks.root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })
  afterAll(() => rmSync(mocks.root, { recursive: true, force: true }))

  const names = Array.from({ length: PACKAGES }, (_, i) => `package-${String(i).padStart(3, '0')}`)

  /** The clock is made up, so that the answer times are the ones above on a busy machine too. */
  async function onTheMadeUpClock<T>(work: Promise<T>): Promise<T> {
    let done = false
    const watched = work.finally(() => {
      done = true
    })
    while (!done) {
      await vi.advanceTimersByTimeAsync(1)
      await new Promise((resolve) => setImmediate(resolve))
    }
    return watched
  }

  const forget = () => {
    clearPackageCache()
    outAtEach = []
  }

  async function scriptedRun(packages = names, npmrc?: string) {
    const dir = join(root, 'project')
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'app',
        dependencies: Object.fromEntries(packages.map((name) => [name, '^1.0.0'])),
      })
    )
    writeFileSync(join(dir, 'package-lock.json'), '{}\n')
    if (npmrc) writeFileSync(join(dir, '.npmrc'), `${npmrc}\n`)
    forget()
    report = ''
    process.exitCode = 0
    await onTheMadeUpClock(
      runCli({ exclude: '', ignore: '', maxDepth: '10', native: false, dir, json: true })
    )
    return JSON.parse(report) as { outdated: unknown[]; failed?: unknown[] }
  }

  const remember = (learnedLimit: number) =>
    writeFileSync(
      join(mocks.root, 'config', 'config.json'),
      JSON.stringify({
        networkProfile: {
          schemaVersion: 1,
          learnedLimit,
          baselineLatencyMs: 40,
          baselineGoodputRps: 100,
          sampleCount: 100,
          updatedAt: new Date().toISOString(),
        },
      })
    )

  const remembered = () =>
    JSON.parse(readFileSync(join(mocks.root, 'config', 'config.json'), 'utf8')).networkProfile
      .learnedLimit as number

  /** The lookups under way on average, leaving out the start and the drain. */
  const usual = () => {
    const middle = outAtEach.slice(100, -24)
    return middle.reduce((sum, out) => sum + out, 0) / middle.length
  }

  it.each([24, 4])('are 24 at once when nothing changed, %i remembered', async (limit) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await scriptedRun()
    remember(limit)

    const result = await scriptedRun()

    expect(outAtEach).toHaveLength(PACKAGES)
    expect(result.outdated).toHaveLength(PACKAGES)
    expect(result.failed ?? []).toEqual([])
    expect(usual()).toBeGreaterThan(22)
    // Answers that say nothing about the line leave what is remembered as it is.
    expect(remembered()).toBe(limit)
  })

  it('are 24 at once where rows show as the answers come in, as in the picker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await scriptedRun()
    forget()

    await onTheMadeUpClock(fetchPackageVersions(names))

    expect(outAtEach).toHaveLength(PACKAGES)
    expect(usual()).toBeGreaterThan(22)
  })

  it.each([
    ['another registry', names, `registry=${PRIVATE}`],
    ['a project with one scope elsewhere', [...names, '@acme/one'], `@acme:registry=${PRIVATE}`],
  ])('stay as few as remembered at %s', async (_, packages, npmrc) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await scriptedRun(packages, npmrc)
    remember(4)

    const result = await scriptedRun(packages, npmrc)

    expect(result.failed ?? []).toEqual([])
    expect(usual()).toBeLessThan(6)
  })
})
