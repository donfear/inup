import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import semver from 'semver'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * With a release-age cooldown, the npm registry is asked for the abbreviated document of a package
 * first, and for the end of the full one, where the publish times are, only when the package changed
 * within the window. Of any other registry every package comes in full, as it always did.
 *
 * So the same project against the same packages has to say and write the same, whether its registry
 * is npm's, one that sends no ranges, or a mirror. This makes up registries and compares them, byte
 * for byte.
 */

const mocks = vi.hoisted(() => ({ spawnSync: vi.fn(), home: '', request: vi.fn() }))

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
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawnSync: mocks.spawnSync }
})
vi.mock('../../src/shared/http/http-request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/http/http-request')>()),
  httpRequest: mocks.request,
}))

import { runCli } from '../../src/cli'
import { setEtagCacheRoot } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { advisoryEndpoint, type Hole } from '../helpers/advisory-endpoint'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'

const NOW = Date.parse('2026-06-15T12:00:00.000Z')
const DAY = 24 * 60
const MIRROR = 'https://mirror.example.com'

interface Release {
  version: string
  /** Seconds since it came out. */
  age: number
  deprecated?: string
  engines?: string
}
interface Package {
  releases: Release[]
  latest: string
  /** Seconds since the last change: never more than the age of any release. */
  modified: number | null
}
interface World {
  packages: Record<string, Package>
  holes: Record<string, Hole[]>
  dependencies: Record<string, string>
  window: number
  exclude: string[]
}

/** The same numbers in [0, 1) for the same seed. */
function randomFrom(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

function worldFrom(seed: number): World {
  const random = randomFrom(seed)
  const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)]
  const chance = (p: number) => random() < p
  const window = pick([DAY, 3 * DAY, 7 * DAY, 8 * DAY, 30 * DAY])
  const edge = window * 60
  // Just inside and just outside the window, well inside it, and years before it.
  const age = () =>
    pick([edge - 1, edge, edge + 1, 30, 3600, Math.floor(random() * edge), edge * 2, 4e7, 9e7])

  const world: World = { packages: {}, holes: {}, dependencies: {}, window, exclude: [] }
  for (let index = 0; index < 8; index++) {
    // A scope of its own for most of the scoped ones; `@lab` is a family in the larger worlds.
    const scope = index % 9 === 0 ? '@lab' : `@lab${index}`
    const name = index % 3 === 0 ? `${scope}/pkg${index}` : `pkg${index}`
    const versions = new Set<string>()
    const count = 1 + Math.floor(random() * 6)
    for (let one = 0; one < count; one++) {
      const version = `${pick([0, 1, 1, 2, 3])}.${pick([0, 1, 2])}.${pick([0, 1, 2])}`
      versions.add(chance(0.15) ? `${version}-${pick(['beta', 'rc'])}.${pick([1, 2])}` : version)
    }
    // Some packages have not changed for years, so that both ways are taken.
    const quiet = chance(0.4)
    const releases = [...versions].sort(semver.rcompare).map((version) => ({
      version,
      age: quiet ? pick([edge + 1, edge * 2, 9e7]) : age(),
      ...(chance(0.15) ? { deprecated: 'gone' } : {}),
      ...(chance(0.3) ? { engines: pick(['>=18', '>=22', '>=99']) } : {}),
    }))
    const youngest = Math.min(...releases.map((release) => release.age))
    world.packages[name] = {
      releases,
      latest: chance(0.8) ? releases[0].version : pick(releases).version,
      // A later change that is no release makes it younger. Now and then a registry says nothing.
      modified: chance(0.1) ? null : chance(0.3) ? Math.floor(random() * youngest) : youngest,
    }
    const installed = chance(0.1) ? '1.1.1' : pick(releases).version
    world.dependencies[name] = `${pick(['^', '^', '~', ''])}${installed}`
    if (chance(0.4)) {
      world.holes[name] = [
        {
          ghsa: `GHSA-${index}`,
          severity: pick(['low', 'high', 'critical']),
          ranges: { [index]: `<${pick(releases).version}` },
        },
      ]
    }
    if (chance(0.15)) world.exclude.push(chance(0.5) ? name : `${name}@${pick(releases).version}`)
  }
  return world
}

let world: World
/** Every document asked for: `short <name>`, `end <name>` or `full <name>`. */
let asked: string[] = []
/** Whether the registry answers a range with that part of the document, or with all of it. */
let ranges = true

const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString()

async function registry(_origin: string, { path, headers }: { path: string; headers: any }) {
  const name = decodeURIComponent(path.slice(1))
  const full = headers.accept === 'application/json'
  const suffix = Number(/^bytes=-(\d+)$/.exec(headers.range ?? '')?.[1])
  asked.push(`${suffix ? 'end' : full ? 'full' : 'short'} ${name}`)
  const pkg = world.packages[name]
  const { releases, latest, modified } = pkg
  const changed = modified === null ? undefined : at(modified)
  const text = JSON.stringify({
    'dist-tags': { latest },
    versions: Object.fromEntries(
      releases.map(({ version, deprecated, engines }) => [
        version,
        { deprecated, engines: engines && { node: engines } },
      ])
    ),
    ...(full
      ? {
          time: {
            modified: changed,
            ...Object.fromEntries(releases.map(({ version, age }) => [version, at(age)])),
          },
        }
      : { modified: changed }),
  })
  const etag = `"${full} ${text.length} ${name}"`
  const answer: Record<string, string> = { etag }
  let body = Buffer.from(text)
  let statusCode = headers['if-none-match'] === etag ? 304 : 200
  if (suffix && ranges) {
    const size = body.length
    body = body.subarray(Math.max(0, size - suffix))
    answer['content-range'] = `bytes ${size - body.length}-${size - 1}/${size}`
    statusCode = 206
  }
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

const COMMANDS = {
  plain: {},
  json: { json: true },
  agent: { agent: true },
  check: { check: true, json: true },
  apply: { apply: true, target: 'latest', json: true },
}

describe('a release-age cooldown that loads full documents only where they count', () => {
  let root: string
  let restoreNpmConfig: () => void
  const originalExitCode = process.exitCode

  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterAll(() => {
    vi.useRealTimers()
    setEtagCacheRoot(null)
  })
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-cooldown-docs-'))
    mocks.home = join(root, 'home')
    mkdirSync(mocks.home)
    restoreNpmConfig = isolateNpmConfig(root)
    mocks.request.mockImplementation(registry)
    mocks.spawnSync.mockReturnValue({ status: 0, signal: null })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    restoreNpmConfig()
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  /** One run in a fresh copy of the project: all it says, and the manifest afterwards. */
  async function run(origin: string | null, flags: object) {
    const dir = join(root, 'project')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir)
    const exclude = world.exclude.map((entry) => `  - '${entry}'\n`).join('')
    const manifest = `${JSON.stringify({ name: 'app', dependencies: world.dependencies }, null, 2)}\n`
    writeFileSync(join(dir, 'package.json'), manifest)
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
    writeFileSync(
      join(dir, 'pnpm-workspace.yaml'),
      `minimumReleaseAge: ${world.window}\n${exclude && `minimumReleaseAgeExclude:\n${exclude}`}`
    )
    if (origin) writeFileSync(join(dir, '.npmrc'), `registry=${origin}/\n`)

    clearPackageCache()
    clearRegistryTargetCache()
    vi.stubGlobal('fetch', advisoryEndpoint(world.holes).fetch)
    const said: string[] = []
    for (const stream of ['log', 'error', 'warn'] as const) {
      vi.spyOn(console, stream).mockImplementation((message) => {
        said.push(`${stream}: ${stripVTControlCharacters(String(message))}`)
      })
    }
    asked = []
    process.exitCode = 0
    const options = { exclude: '', ignore: '', maxDepth: '10', native: false, dir }
    await runCli({ ...options, ...flags })
    return {
      said: said
        .join('\n')
        .replaceAll(origin ?? 'https://registry.npmjs.org', '<registry>')
        .replaceAll(dir, '<project>'),
      exitCode: process.exitCode,
      manifest: readFileSync(join(dir, 'package.json'), 'utf8'),
    }
  }

  it('says and writes the same as with every document in full, on a first and a repeated run', async () => {
    let fullOfAll = 0
    let endsNeeded = 0
    let heldReports = 0
    for (let seed = 1; seed <= 60; seed++) {
      world = worldFrom(seed)
      const [command, flags] = Object.entries(COMMANDS)[seed % 5]
      setEtagCacheRoot(join(root, `cache-${seed}`))

      const expected = await run(MIRROR, flags)
      expect(asked.every((one) => one.startsWith('full '))).toBe(true)
      fullOfAll += asked.length
      // A report that had something to say about a version within the window.
      // Something is held back in the report.
      if (/"heldByCooldown": [1-9]|## Too new|holds? back|Held back/.test(expected.said))
        heldReports++

      ranges = true
      const first = await run(null, flags)
      endsNeeded += asked.filter((one) => one.startsWith('end ')).length
      expect(asked.filter((one) => one.startsWith('full '))).toEqual([])
      expect(first, `seed ${seed}, ${command}, first run`).toEqual(expected)
      expect(await run(null, flags), `seed ${seed}, ${command}, again`).toEqual(expected)
      // One request for a package, where the registry says when it last changed.
      const twice = asked.filter((one) => !one.startsWith('short '))
      expect(twice.filter((one) => world.packages[one.split(' ')[1]].modified !== null)).toEqual([])
      // The third run is the first that has the recent times to read.
      expect(await run(null, flags), `seed ${seed}, ${command}, a third time`).toEqual(expected)

      ranges = false
      setEtagCacheRoot(join(root, `cache-${seed}-no-ranges`))
      expect(await run(null, flags), `seed ${seed}, ${command}, no ranges`).toEqual(expected)
      expect(await run(null, flags), `seed ${seed}, ${command}, no ranges, again`).toEqual(expected)
    }
    // The made-up registries are no good when nothing differs between the two ways.
    expect(endsNeeded).toBeLessThan(fullOfAll * 0.8)
    expect(endsNeeded).toBeGreaterThan(fullOfAll * 0.2)
    expect(heldReports).toBeGreaterThan(20)
  }, 120_000)
})
