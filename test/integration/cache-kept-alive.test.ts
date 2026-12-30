import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The registry cache keeps what is used: an entry that the registry still confirms is not thrown
 * out for being old, so a project that is checked at least once a week downloads a package only
 * when it changed. What no run has used for 14 days goes.
 */

const mocks = vi.hoisted(() => ({ home: '', request: vi.fn() }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})
vi.mock('env-paths', () => ({
  default: () => ({ config: '/nowhere/config', cache: '/nowhere/cache' }),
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
import { isolateNpmConfig } from '../helpers/isolate-npm-config'

const DAY = 24 * 60 * 60 * 1000
const names = ['one', 'two', '@scope/three']
const WINDOW_DAYS = 3650

/** What a package says of itself; another `revision` is a change that is no release. */
let revision = 1
/** `short 200 one`, `end 206 one`, and so on. */
let answers: string[] = []
const released = '2020-01-01T00:00:00.000Z'

async function registry(_origin: string, { path, headers }: { path: string; headers: any }) {
  const name = decodeURIComponent(path.slice(1))
  const full = headers.accept === 'application/json'
  const suffix = Number(/^bytes=-(\d+)$/.exec(headers.range ?? '')?.[1])
  // Changed long after the release, so that a cooldown asks for the publish times.
  const modified = new Date(Date.parse('2025-01-01T00:00:00.000Z') + revision).toISOString()
  let body = Buffer.from(
    JSON.stringify({
      'dist-tags': { latest: '1.1.0' },
      versions: { '1.0.0': {}, '1.1.0': {} },
      ...(full ? { time: { modified, '1.0.0': released, '1.1.0': released } } : { modified }),
    })
  )
  const etag = `"${full} ${revision} ${name}"`
  const answer: Record<string, string> = { etag }
  let statusCode = headers['if-none-match'] === etag ? 304 : 200
  if (suffix) {
    const size = body.length
    body = body.subarray(Math.max(0, size - suffix))
    answer['content-range'] = `bytes ${size - body.length}-${size - 1}/${size}`
    statusCode = 206
  }
  answers.push(`${suffix ? 'end' : full ? 'full' : 'short'} ${statusCode} ${name}`)
  return {
    statusCode,
    headers: answer,
    body: {
      dump: async () => {},
      destroy: () => {},
      async *[Symbol.asyncIterator]() {
        yield statusCode === 304 ? Buffer.alloc(0) : body
      },
    },
  }
}

describe('the registry cache of a project that is checked again and again', () => {
  let root: string
  let cache: string
  let restoreNpmConfig: () => void
  let start: number
  const originalExitCode = process.exitCode

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    start = Date.now()
    root = mkdtempSync(join(tmpdir(), 'inup-cache-alive-'))
    cache = join(root, 'cache')
    mocks.home = join(root, 'home')
    mkdirSync(mocks.home)
    mkdirSync(join(root, 'project'))
    restoreNpmConfig = isolateNpmConfig(root)
    mocks.request.mockImplementation(registry)
    revision = 1
    for (const stream of ['log', 'error', 'warn'] as const) {
      vi.spyOn(console, stream).mockImplementation(() => {})
    }
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    restoreNpmConfig()
    setEtagCacheRoot(null)
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  /** Every file of the cache with the time it carries. */
  function cacheTimes(): Map<string, number> {
    const dir = join(cache, 'v3')
    if (!existsSync(dir)) return new Map()
    return new Map(
      readdirSync(dir).map((name) => [join(dir, name), statSync(join(dir, name)).mtimeMs])
    )
  }

  /** The disk has its own clock: what a run wrote gets the time of that run. */
  function dateWrites(before: Map<string, number>) {
    const then = new Date()
    for (const [file, time] of cacheTimes()) {
      // A renewal carries the time of the run already, far ahead of the clock of the disk.
      if (before.get(file) !== time && time < start + DAY / 2) utimesSync(file, then, then)
    }
  }

  /** One run, that many days after the first, as a new process would make it. */
  async function onDay(day: number, cooldown = false) {
    vi.setSystemTime(start + day * DAY)
    const dir = join(root, 'project')
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'app',
        dependencies: Object.fromEntries(names.map((name) => [name, '^1.0.0'])),
      })
    )
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
    writeFileSync(
      join(dir, 'pnpm-workspace.yaml'),
      cooldown ? `minimumReleaseAge: ${WINDOW_DAYS * 24 * 60}\n` : 'packages: []\n'
    )
    setEtagCacheRoot(cache)
    clearPackageCache()
    clearRegistryTargetCache()
    answers = []
    process.exitCode = 0
    const options = { exclude: '', ignore: '', maxDepth: '10', native: false, dir }
    const before = cacheTimes()
    await runCli({ ...options, json: true, audit: false })
    dateWrites(before)
    expect(process.exitCode).toBe(0)
    return answers.map((one) => one.replace(/ [^ ]+$/, '')).sort()
  }

  const each = (answer: string) => names.map(() => answer)

  it('downloads nothing again while the registry confirms what it has', async () => {
    expect(await onDay(0)).toEqual(each('short 200'))
    for (let day = 1; day <= 40; day++) {
      expect(await onDay(day), `day ${day}`).toEqual(each('short 304'))
    }
  })

  it('keeps what a weekly run uses', async () => {
    await onDay(0)
    for (const day of [6, 12, 18, 24, 30, 36]) {
      expect(await onDay(day), `day ${day}`).toEqual(each('short 304'))
    }
  })

  it('throws out what no run has used for 14 days', async () => {
    await onDay(0)
    await onDay(13)
    expect(await onDay(28)).toEqual(each('short 200'))
  })

  it('keeps the publish times of a cooldown as long as they are used', async () => {
    expect(await onDay(0, true)).toEqual([...each('end 206'), ...each('short 200')])
    for (let day = 1; day <= 30; day++) {
      expect(await onDay(day, true), `day ${day}`).toEqual(each('short 304'))
    }
  })

  it('keeps the publish times that it goes back to after a change that is no release', async () => {
    await onDay(0, true)
    await onDay(1, true)
    for (const day of [13, 20]) {
      revision++
      expect(await onDay(day, true), `day ${day}`).toEqual(each('short 200'))
      // The next run asks about the new state, which the entries of this one answer for.
      expect(await onDay(day + 1, true), `day ${day + 1}`).toEqual(each('short 304'))
    }
  })
})
