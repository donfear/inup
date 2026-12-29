import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What a run with a release-age cooldown loads of a package. Only the full document has the publish
 * times, and it ends with them: the abbreviated one says when the package last changed, and of one
 * that changed within the window the end of the full one is asked for.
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
// No native core unless a test hands one out.
const { nativeTransportMock } = vi.hoisted(() => ({
  nativeTransportMock: vi.fn((): unknown => null),
}))
vi.mock('../../../../src/shared/registry/rust-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/shared/registry/rust-core')>()),
  nativeTransport: nativeTransportMock,
}))
vi.mock('../../../../src/shared/http/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/shared/http/retry')>()),
  sleep: vi.fn().mockResolvedValue(undefined),
}))

import { applyReleaseAgeCooldown, versionsInCooldown } from '../../../../src/shared/cooldown'
import { debugLog } from '../../../../src/shared/debug-logger'
import { setEtagCacheRoot } from '../../../../src/shared/http/etag-store'
import { sleep } from '../../../../src/shared/http/retry'
import {
  clearPackageCache,
  fetchPackageVersions,
  type ReleaseAgePolicy,
} from '../../../../src/shared/registry/npm-registry'
import { parseVersions } from '../../../../src/shared/versions'

const DAY = 24 * 60
const NOW = Date.parse('2026-06-15T12:00:00.000Z')
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

interface Served {
  /** Minutes since each version came out. */
  versions: Record<string, number>
  /** What the abbreviated document says of its last change. The newest version's age by default. */
  modified?: unknown
  /** The status of one of the three answers. */
  status?: { short?: number; end?: number; full?: number }
  /** The ETag of one of the two documents, where a test has a cache entry that names it. */
  etag?: { short?: string; full?: string }
  /** More fields of one version's manifest, which are the publisher's to choose. */
  manifests?: Record<string, object>
  /** What the full document has after the publish times. */
  after?: object
  /** Publish times before the versions, as some old documents of npm have them. */
  timeFirst?: boolean
  /** What `time` of the full document says, instead of the truth. */
  time?: unknown
  /** What the answer to a range request is made of, instead of what npm would send. */
  end?: {
    headers?: Record<string, string | undefined>
    body?: (sent: Buffer) => Buffer
    cutOff?: boolean
  }
  /** Versions the full document already has and the abbreviated one not yet. */
  ahead?: Record<string, number>
  /** `Retry-After` of the answers. */
  retryAfter?: string
}

let served: Record<string, Served> = {}
/** `short`, `end` or `full`, the name and the status, in the order they were asked. */
let asked: string[] = []
/** The headers of every range request. */
let rangeRequests: Record<string, string>[] = []
/** Bytes of the documents the registry sent. */
let sent = 0
/** Bodies that were given up on without being read, and those that were read. */
let destroyed: string[] = []
let read: string[] = []

const timeOf = (versions: Record<string, number>) =>
  Object.fromEntries(Object.entries(versions).map(([version, minutes]) => [version, ago(minutes)]))

const modifiedOf = (name: string, ahead: Record<string, number> = {}) =>
  'modified' in served[name]
    ? served[name].modified
    : ago(Math.min(...Object.values({ ...served[name].versions, ...ahead })))

const listOf = (name: string) =>
  Object.fromEntries(
    Object.keys(served[name].versions).map((version) => [
      version,
      { ...served[name].manifests?.[version] },
    ])
  )

/** The full document as the registry sends it. */
function fullText(name: string): string {
  const { after, timeFirst, time, ahead = {} } = served[name]
  const versions = { ...served[name].versions, ...ahead }
  const list = {
    ...listOf(name),
    ...Object.fromEntries(Object.keys(ahead).map((one) => [one, {}])),
  }
  const times = time ?? { modified: modifiedOf(name, ahead), ...timeOf(versions) }
  return JSON.stringify({
    name,
    'dist-tags': { latest: Object.keys(versions).at(-1) },
    ...(timeFirst ? { time: times, versions: list } : { versions: list, time: times }),
    ...after,
  })
}

const etagOf = (name: string, kind: 'short' | 'full') =>
  served[name].etag?.[kind] ?? `"${kind} ${name} ${JSON.stringify(served[name]).length}"`

async function registry(_origin: string, { path, headers }: { path: string; headers: any }) {
  const name = decodeURIComponent(path.slice(target.pathPrefix.length + 1))
  const suffix = /^bytes=-(\d+)$/.exec(headers.range ?? '')?.[1]
  const kind = suffix ? 'end' : headers.accept === 'application/json' ? 'full' : 'short'
  const { versions, status, end, retryAfter } = served[name]
  const etag = etagOf(name, kind === 'short' ? 'short' : 'full')
  const code =
    status?.[kind] ?? (headers['if-none-match'] === etag ? 304 : kind === 'end' ? 206 : 200)
  asked.push(`${kind} ${name} ${code}`)
  let body = Buffer.from(
    kind === 'short'
      ? JSON.stringify({
          'dist-tags': { latest: Object.keys(versions).at(-1) },
          // Of a manifest it keeps what an install needs.
          versions: Object.fromEntries(
            Object.entries(listOf(name)).map(
              ([version, { deprecated, engines }]: [string, any]) => [
                version,
                { deprecated, engines },
              ]
            )
          ),
          modified: modifiedOf(name),
        })
      : fullText(name)
  )
  const answer: Record<string, string | undefined> = { etag, 'retry-after': retryAfter }
  if (kind === 'end') {
    rangeRequests.push({ ...headers })
    const size = body.length
    body = body.subarray(Math.max(0, size - Number(suffix)))
    answer['content-range'] = `bytes ${size - body.length}-${size - 1}/${size}`
    Object.assign(answer, end?.headers)
    body = end?.body?.(body) ?? body
  }
  if (code !== 200 && code !== 206 && !(code === 416 && kind === 'end')) body = Buffer.from('')
  sent += body.length
  return {
    statusCode: code,
    headers: answer,
    body: {
      dump: async () => {},
      destroy: () => destroyed.push(`${kind} ${name}`),
      async *[Symbol.asyncIterator]() {
        read.push(`${kind} ${name}`)
        if (kind === 'end' && end?.cutOff) {
          yield body.subarray(0, 10)
          throw new Error('aborted')
        }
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
  rangeRequests = []
  destroyed = []
  read = []
  sent = 0
  // One after the other, so that what one answer taught is seen at the next.
  return fetchPackageVersions(names, { releaseAge, concurrency: 1 })
}

/** A package with an old version and one that came out an hour ago. */
const busy = (more: Partial<Served> = {}): Served => ({
  versions: { '1.0.0': 30 * DAY, '1.1.0': 60 },
  ...more,
})
const BUSY_TIMES = { '1.0.0': ago(30 * DAY), '1.1.0': ago(60) }
/** Publish times that would clear `1.1.0`, as a publisher could write them. */
const FORGED = { '1.0.0': ago(30 * DAY), '1.1.0': ago(30 * DAY) }

const cacheEntry = (name: string, full: boolean) =>
  join(
    cacheRoot,
    'v3',
    `${createHash('sha1')
      .update(`https://registry.npmjs.org/${name}${full ? '#full' : ''}`)
      .digest('hex')}.json`
  )

const recentEntry = (name: string, registry = 'https://registry.npmjs.org') =>
  join(
    cacheRoot,
    'v3',
    `${createHash('sha1').update(`${registry}/${name}#recent`).digest('hex')}.json`
  )
/** What names a list of versions in the entry of the recent times. */
const listed = (...versions: string[]) =>
  createHash('sha1').update(JSON.stringify(versions)).digest('hex')

let cacheRoot: string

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

/** What 1.9.1 left, byte for byte: in a generation of the cache of its own. */
const OF_1_9_1 = {
  file: 'e125cedc064021e1c4b68e4001de8b1a2bbc195b.json',
  text: String.raw`{"etag":"W/\"47deffbfb71a701056c86b6f4e7acfd8\"","data":{"latestVersion":"7.0.0","allVersions":["7.0.0","6.0.0","5.0.0","4.0.0","3.0.0","2.1.0","2.0.2","2.0.1","2.0.0","1.1.2","1.1.1","1.1.0","1.0.0","0.1.1","0.1.0"],"prereleaseVersions":[],"enginesNode":">=0.12.0"}}`,
}

describe('registry lookups under a release-age cooldown', () => {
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
    nativeTransportMock.mockReset().mockReturnValue(null)
    vi.mocked(sleep).mockClear()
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

  it('asks for the end of the full one of a package that changed within the window', async () => {
    served = { busy: busy() }
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'end busy 206'])
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
    expect(data).not.toHaveProperty('publishTimesNotNeeded')
    // Uncompressed: a range of a compressed document cannot be read from its middle.
    expect(rangeRequests).toEqual([
      { accept: 'application/json', 'accept-encoding': 'identity', range: 'bytes=-80150' },
    ])
  })

  it('takes only as much of a big document as its publish times need', async () => {
    served = { busy: busy({ manifests: { '1.0.0': { readme: 'x'.repeat(300_000) } } }) }
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'end busy 206'])
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
    expect(sent).toBeLessThan(81_000)
  })

  it.each([
    ['one day', DAY],
    ['eight days', 8 * DAY],
    ['a year', 365 * DAY],
  ])('asks the abbreviated one first with a window of %s', async (_case, minutes) => {
    served = { calm: { versions: { '1.0.0': 400 * DAY } } }
    await lookUp(policy(minutes))
    expect(asked).toEqual(['short calm 200'])
  })

  it('asks for no more than it needs of the packages of one scope', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `@aws-sdk/client-${i}`)
    served = Object.fromEntries(names.map((name) => [name, { versions: { '1.0.0': 30 * DAY } }]))
    await lookUp(policy())
    expect(asked).toEqual(names.map((name) => `short ${name} 200`).sort())
  })

  it.each([
    // A document that says nothing is asked for once more: its entry could be an old one.
    ['is missing', undefined, 2],
    ['is no date', 'yesterday', 1],
    ['is no text', 1_700_000_000_000, 2],
  ])(
    'asks for the publish times when the time of the last change %s',
    async (_case, modified, documents) => {
      served = { pkg: { versions: { '1.0.0': 30 * DAY }, modified } }
      await lookUp(policy())
      expect(asked).toEqual([...Array(documents).fill('short pkg 200'), 'end pkg 206'])
    }
  )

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
    expect(asked).toEqual(['full calm 200'])
    expect(data?.publishTimes).toBeDefined()
  })

  it.each<[string, Partial<Served>]>([
    ["a version's manifest", { manifests: { '1.1.0': { time: FORGED } } }],
    ['a field after them', { after: { repository: { url: 'x', time: FORGED }, users: {} } }],
    ['the very last field', { after: { users: { one: true, time: FORGED } } }],
    ['a readme', { after: { readme: `x,"time":${JSON.stringify(FORGED)}}` } }],
    [
      "a version's manifest, after the registry's own",
      { timeFirst: true, manifests: { '1.1.0': { time: FORGED } } },
    ],
  ])('reads the publish times of the registry, not those in %s', async (_case, forged) => {
    served = { busy: busy(forged) }
    const data = (await lookUp(policy())).get('busy')
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
    expect(asked).toEqual(['short busy 200', 'end busy 206'])
  })

  it('loads the full document where only forged publish times are at its end', async () => {
    served = {
      busy: busy({
        timeFirst: true,
        manifests: { '1.0.0': { filler: 'x'.repeat(100_000) }, '1.1.0': { time: FORGED } },
      }),
    }
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'end busy 206', 'full busy 200'])
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
  })

  it('gives up on an end that has many things that look like publish times', async () => {
    const nested = Array.from({ length: 20 }, () => ({ a: 1, time: FORGED }))
    served = { busy: busy({ after: { contributors: nested } }) }
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'end busy 206', 'full busy 200'])
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
  })

  it.each<[string, Partial<Served>]>([
    ['a version has no publish time', { time: { modified: ago(60), '1.0.0': ago(30 * DAY) } }],
    ['a publish time is no text', { time: { '1.0.0': ago(30 * DAY), '1.1.0': 5 } }],
    ['the end is no JSON', { end: { body: (bytes) => Buffer.alloc(bytes.length, 'x') } }],
    ['the publish times are not at the end', { after: { readme: 'x'.repeat(100_000) } }],
  ])('loads the full document when %s', async (_case, odd) => {
    served = { busy: busy(odd), zed: busy() }
    await lookUp(policy())
    // It was a range, so the registry goes on being asked for them.
    expect(asked).toEqual([
      'short busy 200',
      'end busy 206',
      'full busy 200',
      'short zed 200',
      'end zed 206',
    ])
  })

  it.each<[string, Partial<Served>]>([
    ['sends the whole document', { status: { end: 200 } }],
    ['has no such range', { status: { end: 416 } }],
    ['refuses the request', { status: { end: 400 } }],
    ['sends another part', { end: { headers: { 'content-range': 'bytes 0-9/999999' } } }],
    ['does not say which part', { end: { headers: { 'content-range': undefined } } }],
    ['compresses the part', { end: { headers: { 'content-encoding': 'gzip' } } }],
    ['sends less than it says', { end: { body: (bytes) => bytes.subarray(1) } }],
  ])('asks no more for ranges where the registry %s', async (_case, odd) => {
    served = { busy: busy(odd), zed: busy() }
    const data = await lookUp(policy())
    expect(asked.map((one) => one.replace(/ \d+$/, ''))).toEqual([
      'short busy',
      'end busy',
      'full busy',
      'short zed',
      'full zed',
    ])
    expect(data.get('busy')?.publishTimes).toEqual(BUSY_TIMES)
    expect(data.get('zed')?.publishTimes).toEqual(BUSY_TIMES)

    // Only for that run: the next one asks again.
    setEtagCacheRoot(join(cacheRoot, 'other'))
    await lookUp(policy(), ['zed'])
    expect(asked).toEqual(['short zed 200', 'end zed 206'])
  })

  it('takes an identity encoding for no encoding', async () => {
    served = { busy: busy({ end: { headers: { 'content-encoding': 'identity' } } }) }
    await lookUp(policy())
    expect(asked).toEqual(['short busy 200', 'end busy 206'])
  })

  it.each([200, 416, 500])(
    'reads nothing of a %d to a range request, which may be a whole document',
    async (status) => {
      served = { busy: busy({ status: { end: status } }) }
      await lookUp(policy())
      expect(destroyed).toEqual(['end busy'])
      expect(read).not.toContain('end busy')
    }
  )

  it('closes a part that it will not read', async () => {
    served = { busy: busy({ end: { headers: { 'content-encoding': 'gzip' } } }) }
    await lookUp(policy())
    expect(destroyed).toEqual(['end busy'])
    expect(read).not.toContain('end busy')
  })

  it.each<[string, Partial<Served>]>([
    ['is cut off', { end: { cutOff: true } }],
    ['fails on the server', { status: { end: 500 } }],
  ])(
    'loads the full document when a range %s, and stops asking when that keeps happening',
    async (_case, odd) => {
      served = Object.fromEntries(['a', 'b', 'c', 'd'].map((name) => [name, busy(odd)]))
      served.e = busy()
      const data = await lookUp(policy())
      expect(asked.filter((one) => one.startsWith('end '))).toHaveLength(3)
      expect(asked.filter((one) => one.startsWith('full '))).toHaveLength(5)
      for (const name of Object.keys(served)) {
        expect(data.get(name)?.publishTimes).toEqual(BUSY_TIMES)
      }
      expect(sleep).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['429 that names a wait', { status: { end: 429 }, retryAfter: '2' }, 2000],
    ['429 that names none', { status: { end: 429 } }, 500],
    ['503', { status: { end: 503 } }, 500],
  ])('waits after a %s before it asks for the full document', async (_case, odd, wait) => {
    served = { busy: busy(odd) }
    const data = (await lookUp(policy())).get('busy')
    expect(asked.map((one) => one.split(' ')[0])).toEqual(['short', 'end', 'full'])
    expect(vi.mocked(sleep).mock.calls).toEqual([[wait]])
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
  })

  it('asks a registry that wants a long wait for nothing more of the package', async () => {
    served = { busy: busy({ status: { end: 429 }, retryAfter: '3600' }) }
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'end busy 429'])
    expect(data).toEqual({ latestVersion: 'unknown', allVersions: [] })
  })

  it('sends the token of the registry with the range', async () => {
    Object.assign(target, { authHeader: 'Bearer made-up' })
    served = { busy: busy() }
    await lookUp(policy())
    expect(rangeRequests[0].authorization).toBe('Bearer made-up')
    delete (target as { authHeader?: string }).authHeader
  })

  it('does not ask again for a package the registry does not give', async () => {
    served = { gone: { versions: { '1.0.0': 1 }, status: { short: 404 } } }
    const data = (await lookUp(policy())).get('gone')
    expect(asked).toEqual(['short gone 404'])
    expect(data).toEqual({ latestVersion: 'unknown', allVersions: [] })
  })

  it('reports a package as unknown when its full document fails', async () => {
    served = { busy: busy({ status: { end: 404, full: 404 } }) }
    const data = (await lookUp(policy())).get('busy')
    expect(data).toEqual({ latestVersion: 'unknown', allVersions: [] })
  })

  it('costs a repeated run one request for a package, and no document', async () => {
    served = { busy: busy(), calm: { versions: { '1.0.0': 30 * DAY } } }
    const first = await lookUp(policy())
    const again = await lookUp(policy())
    expect(asked).toEqual(['short busy 304', 'short calm 304'])
    expect(sent).toBe(0)
    expect(again.get('busy')?.publishTimes).toEqual(first.get('busy')?.publishTimes)
  })

  it('keeps the publish times while a package changes without a new version', async () => {
    served = { busy: busy() }
    await lookUp(policy())
    served.busy.etag = { short: '"deprecated since"' }
    served.busy.modified = ago(30)
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200'])
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
  })

  it('asks for the publish times again once there is a new version', async () => {
    served = { busy: busy() }
    await lookUp(policy())
    served.busy.versions['1.2.0'] = 5
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 200', 'end busy 206'])
    expect(data?.publishTimes).toEqual({ ...BUSY_TIMES, '1.2.0': ago(5) })
    expect((await lookUp(policy())).get('busy')?.publishTimes).toEqual(data?.publishTimes)
    expect(asked).toEqual(['short busy 304'])
  })

  it('keeps of the end what a run that loads the full document keeps', async () => {
    served = {
      busy: busy({ manifests: { '1.0.0': { deprecated: 'old', engines: { node: '>=18' } } } }),
    }
    await lookUp(policy())
    const entry = JSON.parse(readFileSync(cacheEntry('busy', true), 'utf8'))
    // The full document's ETag, so that a 304 for it brings this back.
    expect(entry.etag).toBe(etagOf('busy', 'full'))
    expect(JSON.stringify(entry.data)).toBe(JSON.stringify(parseVersions(fullText('busy'))))
  })

  it('keeps no entry under the ETag of a full document that the two disagree on', async () => {
    served = { busy: busy({ time: { modified: ago(1), ...BUSY_TIMES } }) }
    const data = (await lookUp(policy())).get('busy')
    expect(data?.publishTimes).toEqual(BUSY_TIMES)
    expect(existsSync(cacheEntry('busy', true))).toBe(false)
  })

  it('keeps no times apart from documents of two states, and asks again in the next run', async () => {
    served = { busy: busy({ time: { modified: ago(1), ...BUSY_TIMES } }) }
    await lookUp(policy())
    expect(existsSync(recentEntry('busy'))).toBe(false)
    await lookUp(policy())
    expect(asked).toEqual(['short busy 304', 'end busy 206'])
  })

  it('cancels between the two requests', async () => {
    served = { busy: busy() }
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

  it('cancels while the end is asked for', async () => {
    served = { busy: busy() }
    const controller = new AbortController()
    requestSpy.mockImplementation(async (...args: Parameters<typeof registry>) => {
      if (!args[1].headers.range) return registry(...args)
      controller.abort(new Error('cancelled'))
      throw new Error('aborted')
    })
    clearPackageCache()
    asked = []
    await expect(
      fetchPackageVersions(['busy'], { releaseAge: policy(), signal: controller.signal })
    ).rejects.toThrow('cancelled')
    expect(asked).toEqual(['short busy 200'])
  })

  /** Puts the entry of 1.9.2 where that version wrote it, and serves the document it is the copy of. */
  const leftBy192 = (kind: 'short' | 'full', more: Partial<Served> = {}) => {
    const { file, text } = OF_1_9_2[kind]
    mkdirSync(join(cacheRoot, 'v3'), { recursive: true })
    writeFileSync(join(cacheRoot, 'v3', file), text)
    const entry = JSON.parse(text)
    served = {
      'is-number': {
        versions: Object.fromEntries(
          entry.data.allVersions.map((version: string) => [version, 3000 * DAY])
        ),
        etag: { [kind]: entry.etag },
        ...more,
      },
    }
  }

  const entryOf = (name: string) => JSON.parse(readFileSync(cacheEntry(name, false), 'utf8'))

  /** Answers 404 to an abbreviated request that names no ETag: the second one, over an old entry. */
  const refuseSecondRequest = () =>
    requestSpy.mockImplementation(async (...args: Parameters<typeof registry>) => {
      const answer = await registry(...args)
      const { headers } = args[1]
      return headers.range || headers['if-none-match'] ? answer : { ...answer, statusCode: 404 }
    })

  it('replaces an entry of 1.9.2 that says nothing of the last change, once', async () => {
    leftBy192('short')
    const data = (await lookUp(policy())).get('is-number')
    expect(asked).toEqual(['short is-number 304', 'short is-number 200'])
    expect(data).toMatchObject({ latestVersion: '7.0.0', publishTimesNotNeeded: true })
    // What 1.9.2 reads: its own fields, and one more.
    const written = entryOf('is-number')
    expect(written.etag).toBe(JSON.parse(OF_1_9_2.short.text).etag)
    expect(written.data.modified).toBe(ago(3000 * DAY))
    const again = (await lookUp(policy())).get('is-number')
    expect(asked).toEqual(['short is-number 304'])
    expect(sent).toBe(0)
    expect(again?.publishTimesNotNeeded).toBe(true)
  })

  it('asks for the publish times where the replaced entry is of a recent change', async () => {
    leftBy192('short', { modified: ago(60) })
    await lookUp(policy())
    expect(asked).toEqual(['short is-number 304', 'short is-number 200', 'end is-number 206'])
    await lookUp(policy())
    expect(asked).toEqual(['short is-number 304'])
  })

  it('leaves the entry of 1.9.2 as it is for an exempt package', async () => {
    leftBy192('short')
    await lookUp(policy(DAY, ['is-number']))
    expect(asked).toEqual(['short is-number 304'])
    expect(entryOf('is-number').data.modified).toBeUndefined()
  })

  it('goes on with the old entry where the second request fails, and asks afresh after', async () => {
    leftBy192('short', { modified: ago(60) })
    refuseSecondRequest()
    const data = (await lookUp(policy())).get('is-number')
    expect(data?.latestVersion).toBe('7.0.0')
    expect(data?.publishTimes).toHaveProperty('7.0.0')
    // Nothing says which state of the package this is of, so nothing is kept apart for it.
    expect(existsSync(recentEntry('is-number'))).toBe(false)
    requestSpy.mockImplementation(registry)
    await lookUp(policy())
    expect(asked[0]).toBe('short is-number 200')
    expect(entryOf('is-number').data.modified).toBe(ago(60))
  })

  it('keeps no new full ETag with what 1.9.2 cached of an older state', async () => {
    // The abbreviated document is still as 1.9.2 left it, the full one has a version more.
    leftBy192('short', { ahead: { '8.0.0': 60 } })
    served['is-number'].etag = { ...served['is-number'].etag, full: '"of the newer state"' }
    refuseSecondRequest()
    await lookUp(policy())
    expect(existsSync(cacheEntry('is-number', true))).toBe(false)

    // Then both are of the newer state, and no ranges are sent.
    requestSpy.mockImplementation(registry)
    served['is-number'] = {
      versions: { ...served['is-number'].versions, '8.0.0': 60 },
      etag: { full: '"of the newer state"' },
      status: { end: 200 },
    }
    const data = (await lookUp(policy())).get('is-number')
    expect(asked).toEqual(['short is-number 200', 'end is-number 200', 'full is-number 200'])
    expect(data?.latestVersion).toBe('8.0.0')
    expect(data?.publishTimes).toHaveProperty('8.0.0')
  })

  it('asks no third time where the second answer says nothing of the last change either', async () => {
    served = { busy: busy({ modified: undefined }) }
    await lookUp(policy())
    expect(asked).toEqual(['short busy 200', 'short busy 200', 'end busy 206'])
    const data = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 304', 'short busy 200', 'end busy 206'])
    const window = { minimumReleaseAgeMinutes: DAY }
    expect(versionsInCooldown(data!.allVersions, data!.publishTimes, window)).toEqual(
      new Set(['1.1.0'])
    )
  })

  it('starts afresh over what 1.9.1 cached, which is kept elsewhere', async () => {
    mkdirSync(join(cacheRoot, 'v2'), { recursive: true })
    writeFileSync(join(cacheRoot, 'v2', OF_1_9_1.file), OF_1_9_1.text)
    served = { 'is-number': { versions: { '7.0.0': 3000 * DAY } } }
    await lookUp(policy())
    expect(asked).toEqual(['short is-number 200'])
    await lookUp(policy())
    expect(asked).toEqual(['short is-number 304'])
  })

  it('takes the publish times that 1.9.2 cached', async () => {
    leftBy192('full', { modified: ago(60) })
    const data = (await lookUp(policy())).get('is-number')
    expect(asked).toEqual(['short is-number 200'])
    expect(data?.publishTimes?.['7.0.0']).toBe('2018-07-04T15:08:58.238Z')
  })

  it('keeps the recent times of what 1.9.2 cached, and leaves its entry as it was', async () => {
    leftBy192('full', { modified: ago(60) })
    await lookUp(policy())
    expect(existsSync(recentEntry('is-number'))).toBe(true)
    expect(readFileSync(cacheEntry('is-number', true), 'utf8')).toBe(OF_1_9_2.full.text)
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
    expect(cacheEntry('is-number', false)).toBe(join(cacheRoot, 'v3', OF_1_9_2.short.file))
    expect(cacheEntry('is-number', true)).toBe(join(cacheRoot, 'v3', OF_1_9_2.full.file))
  })

  it('asks for the publish times of a cached list that names no prereleases', async () => {
    mkdirSync(join(cacheRoot, 'v3'), { recursive: true })
    const data = { latestVersion: '1.1.0', allVersions: ['1.1.0', '1.0.0'], modified: ago(60) }
    writeFileSync(cacheEntry('busy', false), JSON.stringify({ etag: '"kept"', data }))
    served = { busy: busy({ etag: { short: '"kept"' } }) }
    const found = (await lookUp(policy())).get('busy')
    expect(asked).toEqual(['short busy 304', 'end busy 206'])
    expect(found?.publishTimes).toEqual(BUSY_TIMES)
  })

  describe('the publish times inside the window, kept apart', () => {
    const since = NOW - DAY * 60_000
    const recent = (name: string) => JSON.parse(readFileSync(recentEntry(name), 'utf8'))
    const timesOfBusy = async (releaseAge = policy()) =>
      (await lookUp(releaseAge)).get('busy')?.publishTimes
    /** A first run, and the repeated one that keeps the times apart. */
    const twice = async () => {
      await lookUp(policy())
      await lookUp(policy())
    }

    it('keeps none apart in a first run, which has nothing to read back', async () => {
      served = { busy: busy() }
      await lookUp(policy())
      expect(existsSync(recentEntry('busy'))).toBe(false)
      expect(await timesOfBusy()).toEqual(BUSY_TIMES)
      expect(existsSync(recentEntry('busy'))).toBe(true)
    })

    it('keeps them with the state, the versions and the window they are of', async () => {
      served = { busy: busy() }
      await twice()
      expect(recent('busy')).toEqual({
        etag: ago(60),
        data: {
          since,
          versions: listed('1.1.0', '1.0.0'),
          publishTimes: { '1.1.0': ago(60) },
        },
      })
    })

    it('takes them in a repeated run, and reads the full entry no more', async () => {
      served = { busy: busy() }
      await twice()
      rmSync(cacheEntry('busy', true))
      expect(await timesOfBusy()).toEqual({ '1.1.0': ago(60) })
      expect(asked).toEqual(['short busy 304'])
    })

    it('holds back and reports the same as with every time', async () => {
      served = {
        busy: {
          versions: {
            '1.0.0': 30 * DAY,
            '1.0.5': 2 * DAY,
            '1.0.6': DAY,
            '1.0.7': DAY - 1,
            '1.1.0': 60,
            '2.0.0': 45,
            '2.1.0-beta.1': 30,
          },
        },
      }
      const all = (await lookUp(policy())).get('busy')!
      await lookUp(policy())
      const kept = (await lookUp(policy())).get('busy')!
      expect(Object.keys(kept.publishTimes!)).toHaveLength(4)

      const versions = [...all.allVersions, ...all.prereleaseVersions!]
      for (const exemptRanges of [[], ['1.1.0'], ['^2.0.0'], ['*']]) {
        const window = { minimumReleaseAgeMinutes: DAY, exemptRanges }
        expect(versionsInCooldown(versions, kept.publishTimes, window)).toEqual(
          versionsInCooldown(versions, all.publishTimes, window)
        )
        for (const installed of ['1.0.0', '1.1.0', '2.1.0-beta.1']) {
          const decide = (data: typeof all) => {
            const context = { ...window, installed: semver.parse(installed), specifier: installed }
            const { data: offered, ...said } = applyReleaseAgeCooldown(data, context)
            return { ...said, offered: { ...offered, publishTimes: undefined } }
          }
          expect(decide(kept)).toEqual(decide(all))
        }
      }
    })

    it('takes every time again for a longer window, and keeps what that one needs', async () => {
      served = { busy: busy() }
      await twice()
      expect(await timesOfBusy(policy(60 * DAY))).toEqual(BUSY_TIMES)
      expect(recent('busy').data.publishTimes).toEqual(BUSY_TIMES)
      expect(await timesOfBusy()).toEqual(BUSY_TIMES)
    })

    it('does not take them after the clock went back', async () => {
      served = { busy: busy() }
      await twice()
      vi.setSystemTime(NOW - 2 * DAY * 60_000)
      try {
        expect(await timesOfBusy()).toEqual(BUSY_TIMES)
      } finally {
        vi.setSystemTime(NOW)
      }
    })

    it('does not take those of an earlier state of the package', async () => {
      served = { busy: busy() }
      await twice()
      served.busy.etag = { short: '"deprecated since"' }
      served.busy.modified = ago(30)
      expect(await timesOfBusy()).toEqual(BUSY_TIMES)
      expect(recent('busy').etag).toBe(ago(30))
    })

    it('does not take those of other versions, as many, with the same last change', async () => {
      served = { busy: busy({ modified: ago(30) }) }
      await twice()
      served.busy.versions = { '1.0.0': 30 * DAY, '1.2.0': 45 }
      served.busy.etag = { short: '"another list"' }
      expect(await timesOfBusy()).toEqual({ '1.0.0': ago(30 * DAY), '1.2.0': ago(45) })
      expect(asked).toEqual(['short busy 200', 'end busy 206'])
    })

    // Taken, the first of these would hold nothing back: each of the others is it with one flaw.
    const good = {
      etag: ago(60),
      data: { since, versions: listed('1.1.0', '1.0.0'), publishTimes: {} },
    }
    const withData = (data: object) => JSON.stringify({ ...good, data: { ...good.data, ...data } })
    it.each([
      ['nothing', ''],
      ['cut off', JSON.stringify(good).slice(0, -5)],
      ['written over by a second run', `${JSON.stringify(good)}"}}`],
      ['no object', '"recent"'],
      ['no data', JSON.stringify({ etag: good.etag })],
      ['of another state', JSON.stringify({ ...good, etag: ago(61) })],
      ['of other versions', withData({ versions: listed('1.1.0') })],
      ['of no window', withData({ since: undefined })],
      ['of a window that is null', withData({ since: null })],
      ['of a window in words', withData({ since: 'yesterday' })],
      ['without times', withData({ publishTimes: undefined })],
      ['with times that are null', withData({ publishTimes: null })],
      ['with a list of times', withData({ publishTimes: [] })],
      ['with a word for the times', withData({ publishTimes: 'none' })],
      ['with a number for a time', withData({ publishTimes: { '1.1.0': 5 } })],
      ['with a time that is no date', withData({ publishTimes: { '1.1.0': 'soon' } })],
      ['with a time outside its window', withData({ publishTimes: { '1.1.0': ago(2 * DAY) } })],
      ['with a version that is not listed', withData({ publishTimes: { '9.9.9': ago(60) } })],
    ])('takes no entry that is %s', async (_what, text) => {
      served = { busy: busy() }
      await twice()
      writeFileSync(recentEntry('busy'), text)
      expect(await timesOfBusy()).toEqual(BUSY_TIMES)
      expect(asked).toEqual(['short busy 304'])
      expect(recent('busy').data.publishTimes).toEqual({ '1.1.0': ago(60) })
    })

    it('takes an entry with no time in it, where no version is inside the window', async () => {
      served = { busy: busy() }
      await twice()
      writeFileSync(recentEntry('busy'), JSON.stringify(good))
      expect(await timesOfBusy()).toEqual({})
    })

    it('keeps none where a time cannot be read', async () => {
      served = { busy: busy({ time: { modified: ago(60), ...BUSY_TIMES, '1.1.0': 'soon' } }) }
      expect(await timesOfBusy()).toEqual({ ...BUSY_TIMES, '1.1.0': 'soon' })
      expect(await timesOfBusy()).toEqual({ ...BUSY_TIMES, '1.1.0': 'soon' })
      expect(existsSync(recentEntry('busy'))).toBe(false)
    })

    it('takes nothing of what another registry left', async () => {
      served = { busy: busy() }
      await twice()
      target.origin = 'https://registry.yarnpkg.com'
      // The same state and versions, but the newest one is older here.
      served.busy = busy({
        modified: ago(60),
        time: { modified: ago(60), ...BUSY_TIMES, '1.1.0': ago(90) },
      })
      expect(await timesOfBusy()).toEqual({ ...BUSY_TIMES, '1.1.0': ago(90) })
      await lookUp(policy())
      expect(existsSync(recentEntry('busy', 'https://registry.yarnpkg.com'))).toBe(true)
      target.origin = 'https://mirror.example.com'
      expect(await timesOfBusy()).toEqual({ ...BUSY_TIMES, '1.1.0': ago(90) })
      expect(asked).toEqual(['full busy 200'])
    })
  })

  describe('with the native core', () => {
    /** Answers the abbreviated documents, and a range with what `tail` says. */
    function core(tail?: (request: any, signal?: AbortSignal) => Promise<object>) {
      const fetch = vi.fn(async ({ url, fullMetadata }: any) => {
        const name = url.slice(url.lastIndexOf('/') + 1)
        asked.push(`native ${fullMetadata ? 'full' : 'short'} ${name}`)
        const data = parseVersions(fullText(name))
        const known = { ...data, publishTimes: fullMetadata ? data.publishTimes : undefined }
        return {
          kind: 'success',
          dataJson: JSON.stringify({
            ...known,
            modified: fullMetadata ? undefined : modifiedOf(name),
          }),
          revalidated: false,
          bytes: 10,
          latencyMs: 1,
          status: 200,
        }
      })
      const fetchTail =
        tail &&
        vi.fn(async (request: any, signal?: AbortSignal) => {
          asked.push(`native end ${request.url.slice(request.url.lastIndexOf('/') + 1)}`)
          return { revalidated: false, bytes: 0, latencyMs: 1, ...(await tail(request, signal)) }
        })
      nativeTransportMock.mockReturnValue({ fetch, fetchTail, takeReceivedBytes: () => 0 })
      return { fetch, fetchTail }
    }
    const end = (name: string) => ({
      kind: 'end',
      text: fullText(name).slice(-500),
      etag: '"of the core"',
      bytes: 500,
      status: 206,
    })

    it('asks it for the end as well', async () => {
      served = { busy: busy() }
      Object.assign(target, { authHeader: 'Bearer made-up' })
      const { fetchTail } = core(async () => end('busy'))
      const data = (await lookUp(policy())).get('busy')
      delete (target as { authHeader?: string }).authHeader
      expect(asked).toEqual(['native short busy', 'native end busy'])
      expect(fetchTail?.mock.calls[0][0]).toEqual({
        url: 'https://registry.npmjs.org/busy',
        authorization: 'Bearer made-up',
        bytes: 80_150,
      })
      expect(data?.publishTimes).toEqual(BUSY_TIMES)
      expect(JSON.parse(readFileSync(cacheEntry('busy', true), 'utf8')).etag).toBe('"of the core"')
      expect(requestSpy).not.toHaveBeenCalled()
    })

    it('replaces an entry of 1.9.2, which the core reads and names the ETag of', async () => {
      leftBy192('short')
      // As the core does it: it names the ETag of the file it was given, and writes a new one.
      const fetch = vi.fn(async ({ url, cacheFile }: any) => {
        const name = url.slice(url.lastIndexOf('/') + 1)
        const cached = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : null
        const etag = etagOf(name, 'short')
        const revalidated = cached?.etag === etag
        asked.push(`native short ${name} ${revalidated ? 304 : 200}`)
        const data = revalidated
          ? cached.data
          : {
              ...parseVersions(fullText(name)),
              publishTimes: undefined,
              modified: modifiedOf(name),
            }
        if (!revalidated) writeFileSync(cacheFile, JSON.stringify({ etag, data }))
        const dataJson = JSON.stringify(data)
        return { kind: 'success', dataJson, revalidated, bytes: 0, latencyMs: 1, status: 200 }
      })
      nativeTransportMock.mockReturnValue({ fetch, takeReceivedBytes: () => 0 })
      const data = (await lookUp(policy())).get('is-number')
      expect(asked).toEqual(['native short is-number 304', 'native short is-number 200'])
      expect(data?.publishTimesNotNeeded).toBe(true)
      await lookUp(policy())
      expect(asked).toEqual(['native short is-number 304'])
    })

    it('takes the end through Node where the core has no ranges, and says nothing of it', async () => {
      const warn = vi.spyOn(debugLog, 'warn')
      served = { busy: busy() }
      core()
      const data = (await lookUp(policy())).get('busy')
      expect(asked).toEqual(['native short busy', 'end busy 206'])
      expect(data?.publishTimes).toEqual(BUSY_TIMES)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('leaves to Node what the core cannot do, for the rest of the run', async () => {
      served = { busy: busy(), zed: busy() }
      const { fetch, fetchTail } = core(async () => ({
        kind: 'fallback',
        errorClass: 'tls',
        status: 0,
      }))
      const data = await lookUp(policy())
      expect(asked).toEqual([
        'native short busy',
        'native end busy',
        'end busy 206',
        'short zed 200',
        'end zed 206',
      ])
      expect([fetch.mock.calls.length, fetchTail?.mock.calls.length]).toEqual([1, 1])
      expect(data.get('zed')?.publishTimes).toEqual(BUSY_TIMES)
    })

    it('asks it for no more ranges once the registry sent none', async () => {
      served = { busy: busy(), zed: busy() }
      core(async () => ({ kind: 'refused', status: 200 }))
      await lookUp(policy())
      expect(asked).toEqual([
        'native short busy',
        'native end busy',
        'native full busy',
        'native short zed',
        'native full zed',
      ])
    })

    it.each([
      ['retryable', { kind: 'retryable', status: 500 }],
      ['transient', { kind: 'transient', status: 0 }],
      ['cancelled', { kind: 'cancelled', status: 0 }],
    ])('loads the full document after a %s range', async (_case, outcome) => {
      served = { busy: busy() }
      core(async () => outcome)
      const data = (await lookUp(policy())).get('busy')
      expect(asked).toEqual(['native short busy', 'native end busy', 'native full busy'])
      expect(data?.publishTimes).toEqual(BUSY_TIMES)
    })

    it('waits as long as the registry asks before it loads the full document', async () => {
      served = { busy: busy() }
      core(async () => ({ kind: 'congested', status: 429, retryAfter: '2' }))
      await lookUp(policy())
      expect(vi.mocked(sleep).mock.calls).toEqual([[2000]])
    })

    it('waits half a second where the registry names no time', async () => {
      served = { busy: busy() }
      core(async () => ({ kind: 'congested', status: 503 }))
      const data = (await lookUp(policy())).get('busy')
      expect(vi.mocked(sleep).mock.calls).toEqual([[500]])
      expect(data?.publishTimes).toEqual(BUSY_TIMES)
    })

    it('takes an end that has no ETag, and caches nothing of it', async () => {
      served = { busy: busy() }
      const { etag: _none, ...untagged } = end('busy')
      core(async () => untagged)
      const data = (await lookUp(policy())).get('busy')
      expect(data?.publishTimes).toEqual(BUSY_TIMES)
      expect(existsSync(cacheEntry('busy', true))).toBe(false)
    })

    it('cancels its range request with the run', async () => {
      served = { busy: busy() }
      const controller = new AbortController()
      core(async (_request, signal) => {
        expect(signal).toBe(controller.signal)
        controller.abort(new Error('cancelled'))
        return { kind: 'cancelled', status: 0 }
      })
      clearPackageCache()
      asked = []
      await expect(
        fetchPackageVersions(['busy'], { releaseAge: policy(), signal: controller.signal })
      ).rejects.toThrow('cancelled')
      expect(asked).toEqual(['native short busy', 'native end busy'])
    })
  })

  it.each<[string, Partial<Served>]>([
    [
      'says it sends more than was asked for',
      {
        after: { readme: 'x'.repeat(100_000) },
        end: { headers: { 'content-range': 'bytes 0-99999999/100000000' } },
      },
    ],
    ['sends more than it says', { end: { body: (bytes) => Buffer.concat([bytes, bytes]) } }],
  ])('takes no range that %s', async (_case, odd) => {
    served = { busy: busy(odd), zed: busy() }
    await lookUp(policy())
    expect(asked.map((one) => one.replace(/ \d+$/, ''))).toEqual([
      'short busy',
      'end busy',
      'full busy',
      'short zed',
      'full zed',
    ])
  })

  it('keeps the time of the last change across a 304', async () => {
    served = { calm: { versions: { '1.0.0': 30 * DAY } } }
    await lookUp(policy())
    const data = (await lookUp(policy())).get('calm')
    expect(asked).toEqual(['short calm 304'])
    expect(data?.publishTimesNotNeeded).toBe(true)
  })
})
