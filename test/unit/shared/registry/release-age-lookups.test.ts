import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Which document of a package a run with a release-age cooldown loads. Only the full one has the
 * publish times; the abbreviated one says when the package last changed.
 */
const { target, requestSpy } = vi.hoisted(() => ({
  target: { origin: 'https://registry.npmjs.org', pathPrefix: '' },
  requestSpy: vi.fn(),
}))
vi.mock('../../../../src/shared/registry/registry-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/shared/registry/registry-config')>()),
  registryTargetFor: () => target,
}))
vi.mock('../../../../src/shared/http/http-request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/shared/http/http-request')>()),
  httpRequest: requestSpy,
}))
vi.mock('../../../../src/shared/http/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/shared/http/retry')>()),
  sleep: vi.fn().mockResolvedValue(undefined),
}))

import { setEtagCacheRoot } from '../../../../src/shared/http/etag-store'
import {
  clearPackageCache,
  fetchPackageVersions,
  type ReleaseAgePolicy,
} from '../../../../src/shared/registry/npm-registry'

const DAY = 24 * 60
const NOW = Date.parse('2026-06-15T12:00:00.000Z')
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

interface Served {
  /** Minutes since each version came out. */
  versions: Record<string, number>
  /** What the abbreviated document says of its last change. The newest version's age by default. */
  modified?: unknown
  /** The status of one of the two documents. */
  status?: { short?: number; full?: number }
  /** The ETag of one of the two documents, where a test has a cache entry that names it. */
  etag?: { short?: string; full?: string }
}

let served: Record<string, Served> = {}
/** `short <name>` or `full <name>`, with the status, in the order they were asked. */
let asked: string[] = []
/** Bytes of the documents the registry sent. */
let sent = 0

async function registry(_origin: string, { path, headers }: { path: string; headers: any }) {
  const name = decodeURIComponent(path.slice(target.pathPrefix.length + 1))
  const kind = headers.accept === 'application/json' ? 'full' : 'short'
  const { versions, modified, status, etag: given } = served[name]
  const etag = given?.[kind] ?? `"${kind} ${JSON.stringify(served[name])}"`
  const code = status?.[kind] ?? (headers['if-none-match'] === etag ? 304 : 200)
  asked.push(`${kind} ${name} ${code}`)
  const document = {
    versions: Object.fromEntries(Object.keys(versions).map((version) => [version, {}])),
    ...(kind === 'short'
      ? {
          modified:
            'modified' in served[name] ? modified : ago(Math.min(...Object.values(versions))),
        }
      : {
          time: Object.fromEntries(
            Object.entries(versions).map(([version, minutes]) => [version, ago(minutes)])
          ),
        }),
  }
  const body = Buffer.from(code === 200 ? JSON.stringify(document) : '')
  sent += body.length
  return {
    statusCode: code,
    headers: { etag },
    body: {
      dump: async () => {},
      async *[Symbol.asyncIterator]() {
        yield body
      },
    },
  }
}

const policy = (minutes = DAY, exempt: string[] = []): ReleaseAgePolicy => ({
  minutes,
  isExempt: (name) => exempt.includes(name),
})

const lookUp = async (releaseAge: ReleaseAgePolicy, names = Object.keys(served)) => {
  clearPackageCache()
  asked = []
  sent = 0
  return fetchPackageVersions(names, { releaseAge })
}

/** Packages that each have an old version and one that is `minutes` old. */
const family = (names: string[], minutes: number): Record<string, Served> =>
  Object.fromEntries(
    names.map((name) => [name, { versions: { '1.0.0': 90 * DAY, '1.1.0': minutes } }])
  )

/**
 * What inup 1.9.2 left in its cache for `is-number`, byte for byte: the abbreviated document from a
 * run without a cooldown, the full one from a run with it. The names are the SHA-1 of the address,
 * with `#full` for the second.
 */
const OF_1_9_2 = {
  short: {
    file: 'e125cedc064021e1c4b68e4001de8b1a2bbc195b.json',
    text: String.raw`{"etag":"W/\"47deffbfb71a701056c86b6f4e7acfd8\"","data":{"latestVersion":"7.0.0","allVersions":["7.0.0","6.0.0","5.0.0","4.0.0","3.0.0","2.1.0","2.0.2","2.0.1","2.0.0","1.1.2","1.1.1","1.1.0","1.0.0","0.1.1","0.1.0"],"prereleaseVersions":[],"latestTag":"7.0.0","engines":[{"text":">=0.12.0","runs":[[0,1]]},{"text":">=0.10.0","runs":[[1,15]]}]}}`,
  },
  full: {
    file: '8a5eb248471a8b170082e4012af7876c577cb90e.json',
    text: String.raw`{"etag":"W/\"5cefdbc91d0fe57d1c3110d2a0141612\"","data":{"latestVersion":"7.0.0","allVersions":["7.0.0","6.0.0","5.0.0","4.0.0","3.0.0","2.1.0","2.0.2","2.0.1","2.0.0","1.1.2","1.1.1","1.1.0","1.0.0","0.1.1","0.1.0"],"prereleaseVersions":[],"latestTag":"7.0.0","engines":[{"text":">=0.12.0","runs":[[0,1]]},{"text":">=0.10.0","runs":[[1,15]]}],"publishTimes":{"7.0.0":"2018-07-04T15:08:58.238Z","6.0.0":"2018-03-31T17:02:39.953Z","5.0.0":"2018-01-29T03:06:41.225Z","4.0.0":"2017-10-17T05:43:56.559Z","3.0.0":"2016-09-11T00:51:30.912Z","2.1.0":"2015-11-22T13:56:56.624Z","2.0.2":"2015-05-03T05:59:55.976Z","2.0.1":"2015-05-03T04:27:13.630Z","2.0.0":"2015-05-02T08:11:57.926Z","1.1.2":"2015-03-05T18:57:33.841Z","1.1.1":"2015-03-05T18:37:07.633Z","1.1.0":"2015-01-24T10:33:21.598Z","1.0.0":"2015-01-24T10:16:54.470Z","0.1.1":"2014-09-22T03:37:27.931Z","0.1.0":"2014-09-22T01:58:51.592Z"}}}`,
  },
}

describe('registry lookups under a release-age cooldown', () => {
  let cacheRoot: string

  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterAll(() => {
    vi.useRealTimers()
    setEtagCacheRoot(null)
  })
  beforeEach(() => {
    if (cacheRoot) rmSync(cacheRoot, { recursive: true, force: true })
    cacheRoot = mkdtempSync(join(tmpdir(), 'inup-release-age-'))
    setEtagCacheRoot(cacheRoot)
    requestSpy.mockReset().mockImplementation(registry)
    target.origin = 'https://registry.npmjs.org'
    target.pathPrefix = ''
    served = {}
  })

  it('takes the abbreviated document of a package that did not change within the window', async () => {
    served = { calm: { versions: { '1.0.0': 30 * DAY, '1.1.0': DAY } } }
    const data = (await lookUp(policy())).get('calm')
    expect(asked).toEqual(['short calm 200'])
    expect(data).toMatchObject({ latestVersion: '1.1.0', publishTimesNotNeeded: true })
    expect(data?.publishTimes).toBeUndefined()
  })

  it('loads the full one of a package that changed within the window', async () => {
    served = { busy: { versions: { '1.0.0': 30 * DAY, '1.1.0': DAY - 1 } } }
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'full busy 200'])
    expect(data?.publishTimes).toEqual({ '1.0.0': ago(30 * DAY), '1.1.0': ago(DAY - 1) })
    expect(data).not.toHaveProperty('publishTimesNotNeeded')
  })

  it.each([
    ['is missing', undefined],
    ['is no date', 'yesterday'],
    ['is no text', 1_700_000_000_000],
  ])('loads the full one when the time of the last change %s', async (_case, modified) => {
    served = { pkg: { versions: { '1.0.0': 30 * DAY }, modified } }
    await lookUp(policy())
    expect(asked).toEqual(['short pkg 200', 'full pkg 200'])
  })

  it('needs no publish times for a package that is exempt', async () => {
    served = { own: { versions: { '1.0.0': 1 } } }
    const data = (await lookUp(policy(DAY, ['own']))).get('own')
    expect(asked).toEqual(['short own 200'])
    expect(data?.publishTimesNotNeeded).toBe(true)
  })

  it('trusts the last change at registry.yarnpkg.com, which serves the same documents', async () => {
    target.origin = 'https://registry.yarnpkg.com'
    served = { calm: { versions: { '1.0.0': 30 * DAY } } }
    await lookUp(policy())
    expect(asked).toEqual(['short calm 200'])
  })

  it.each([
    ['a mirror', 'https://mirror.example.com', ''],
    ['a path on the npm host', 'https://registry.npmjs.org', '/proxy'],
    ['the npm host without TLS', 'http://registry.npmjs.org', ''],
  ])('takes no word of %s about the last change', async (_case, origin, pathPrefix) => {
    Object.assign(target, { origin, pathPrefix })
    served = { calm: { versions: { '1.0.0': 30 * DAY } } }
    const data = (await lookUp(policy(DAY, ['calm']))).get('calm')
    expect(asked.map((one) => one.split(' ')[0])).toEqual(['full'])
    expect(data?.publishTimes).toBeDefined()
  })

  it('asks for the full one right away when most packages will need it: a long window', async () => {
    served = { calm: { versions: { '1.0.0': 90 * DAY } } }
    await lookUp(policy(8 * DAY))
    expect(asked).toEqual(['full calm 200'])
    // A run that has no full document of it from before.
    setEtagCacheRoot(join(cacheRoot, 'other'))
    await lookUp(policy(7 * DAY))
    expect(asked).toEqual(['short calm 200'])
  })

  it.each([
    ['every package', (_i: number) => true, 8],
    ['two in three', (i: number) => i % 3 !== 0, 8],
    ['every second one', (i: number) => i % 2 === 1, 40],
  ])(
    'goes on asking first only while at most half need both: %s',
    async (_case, recent, shorts) => {
      served = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          // Looked up in the order of their names.
          `pkg${String(i).padStart(2, '0')}`,
          { versions: { '1.0.0': recent(i) ? 60 : 30 * DAY } },
        ])
      )
      clearPackageCache()
      asked = []
      await fetchPackageVersions(Object.keys(served), { releaseAge: policy(), concurrency: 1 })
      expect(asked.filter((one) => one.startsWith('short '))).toHaveLength(shorts)
    }
  )

  it('costs a family of one scope no request and no byte more than full documents do', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `@aws-sdk/client-${i}`)
    served = family(names, 60)
    // Another registry gets every full document and nothing else.
    target.origin = 'https://mirror.example.com'
    await lookUp(policy())
    const full = { requests: asked.length, bytes: sent }

    target.origin = 'https://registry.npmjs.org'
    await lookUp(policy())
    expect({ requests: asked.length, bytes: sent }).toEqual(full)
    expect(full.requests).toBe(30)
  })

  it('asks for less where the packages are no family', async () => {
    served = family(['alpha', 'beta', '@one/a', '@two/b', '@types/a', '@types/b'], 30 * DAY)
    await lookUp(policy())
    expect(asked.filter((one) => one.startsWith('short '))).toHaveLength(6)
    expect(asked).toHaveLength(6)
  })

  it('asks for the full document of every package of a scope that the run has two of', async () => {
    served = family(['@babel/core', '@babel/parser', 'lone'], 30 * DAY)
    await lookUp(policy())
    expect(asked.sort()).toEqual([
      'full @babel/core 200',
      'full @babel/parser 200',
      'short lone 200',
    ])
  })

  it('needs no publish times for an exempt family', async () => {
    served = family(['@own/a', '@own/b'], 1)
    await lookUp(policy(DAY, ['@own/a', '@own/b']))
    expect(asked.sort()).toEqual(['short @own/a 200', 'short @own/b 200'])
  })

  it('does not ask again for a package the registry does not give', async () => {
    served = { gone: { versions: { '1.0.0': 1 }, status: { short: 404 } } }
    const data = (await lookUp(policy())).get('gone')
    expect(asked).toEqual(['short gone 404'])
    expect(data).toEqual({ latestVersion: 'unknown', allVersions: [] })
  })

  it('reports a package as unknown when only its full document fails', async () => {
    served = { busy: { versions: { '1.0.0': 1 }, status: { full: 404 } } }
    const data = (await lookUp(policy())).get('busy')
    expect(data).toEqual({ latestVersion: 'unknown', allVersions: [] })
  })

  it('asks for the full document again where the last run needed it', async () => {
    served = { busy: { versions: { '1.0.0': 30 * DAY, '1.1.0': 60 } } }
    await lookUp(policy())
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['full busy 304'])
    expect(data?.publishTimes).toHaveProperty('1.1.0')

    // Also once nothing in it is recent: the registry confirms it without sending it.
    vi.setSystemTime(NOW + DAY * 60_000)
    await lookUp(policy())
    expect(asked).toEqual(['full busy 304'])
    expect(sent).toBe(0)
    vi.setSystemTime(NOW)
  })

  /** Puts the entry of 1.9.2 where that version wrote it, and serves the document it is the copy of. */
  const leftBy192 = (kind: 'short' | 'full') => {
    const { file, text } = OF_1_9_2[kind]
    mkdirSync(join(cacheRoot, 'v3'), { recursive: true })
    writeFileSync(join(cacheRoot, 'v3', file), text)
    served = {
      'is-number': {
        versions: { '7.0.0': 3000 * DAY },
        etag: { [kind]: JSON.parse(text).etag },
      },
    }
  }

  it('asks for the full document where 1.9.2 cached one with no time of the last change', async () => {
    leftBy192('short')
    const data = (await lookUp(policy())).get('is-number')
    expect(asked).toEqual(['short is-number 304', 'full is-number 200'])
    expect(data?.publishTimes).toHaveProperty('7.0.0')
    await lookUp(policy())
    expect(asked).toEqual(['full is-number 304'])
  })

  it('takes the full document that 1.9.2 cached', async () => {
    leftBy192('full')
    const data = (await lookUp(policy())).get('is-number')
    expect(asked).toEqual(['full is-number 304'])
    expect(data?.publishTimes?.['7.0.0']).toBe('2018-07-04T15:08:58.238Z')
  })

  it('writes entries that 1.9.2 reads: the same place, and only one field more', async () => {
    served = { 'is-number': { versions: { '7.0.0': 3000 * DAY } } }
    await lookUp(policy())
    const written = JSON.parse(readFileSync(join(cacheRoot, 'v3', OF_1_9_2.short.file), 'utf8'))
    const before = JSON.parse(OF_1_9_2.short.text)
    expect(Object.keys(written)).toEqual(Object.keys(before))
    const { modified, ...rest } = written.data
    expect(modified).toBe(ago(3000 * DAY))
    // The registry of these tests sends no dist-tags and no engines, which the real one did.
    expect(Object.keys(before.data)).toEqual(expect.arrayContaining(Object.keys(rest)))
  })

  it('keeps the time of the last change across a 304', async () => {
    served = { calm: { versions: { '1.0.0': 30 * DAY } } }
    await lookUp(policy())
    const data = (await lookUp(policy())).get('calm')
    expect(asked).toEqual(['short calm 304'])
    expect(data?.publishTimesNotNeeded).toBe(true)
  })

  it('cancels between the two documents', async () => {
    served = { busy: { versions: { '1.0.0': 1 } } }
    const controller = new AbortController()
    requestSpy.mockImplementation(async (...args: Parameters<typeof registry>) => {
      const response = await registry(...args)
      controller.abort(new Error('cancelled'))
      return response
    })
    clearPackageCache()
    asked = []
    await expect(
      fetchPackageVersions(['busy'], { releaseAge: policy(), signal: controller.signal })
    ).rejects.toThrow('cancelled')
    expect(asked).toEqual(['short busy 200'])
  })
})
