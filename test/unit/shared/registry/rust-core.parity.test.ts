import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import * as semver from 'semver'
import { afterAll, describe, expect, it } from 'vitest'
import {
  readEtag,
  setEtagCacheEnabled,
  setEtagCacheRoot,
  writeEtag,
} from '../../../../src/shared/http/etag-store'
import {
  activeCore,
  configureNativeCore,
  detectHost,
  nativeAbi,
  packumentDecoder,
  setRustCoreEnvironment,
} from '../../../../src/shared/registry/rust-core'
import { parseVersions } from '../../../../src/shared/versions'

// The real addon from `pnpm native:build`, loaded through inup's own loader,
// against parseVersions and writeEtag. Skipped where the addon is not built;
// CI sets INUP_PARITY_REQUIRED=1 after placing it, so a missing build fails.
const abi = nativeAbi(detectHost())
const devBuild = abi
  ? join(__dirname, '..', '..', '..', '..', 'native', 'out', `inup.${abi}.node`)
  : null
const built = devBuild !== null && existsSync(devBuild)
const required = process.env.INUP_PARITY_REQUIRED === '1'
const testRequire = createRequire(__filename)

const packuments: Record<string, unknown> = {
  typical: {
    name: 'x',
    'dist-tags': { latest: '1.10.0' },
    versions: {
      '1.0.0': {},
      '1.2.0': {},
      '1.10.0': { deprecated: 'use y', engines: { node: '>=18' } },
      '2.0.0-beta.1': {},
      '2.0.0-beta.10': {},
      '2.0.0-alpha': {},
      '1.0.0+build.1': {},
      'not-a-version': {},
    },
  },
  prereleaseOnly: {
    'dist-tags': { latest: '1.0.0-rc.1', next: '1.0.0-rc.2' },
    versions: {
      '1.0.0-rc.1': { engines: { node: '>=20' } },
      '1.0.0-rc.2': { deprecated: true, engines: { node: '>=22' } },
    },
  },
  sharedNotes: {
    'dist-tags': { latest: '2.0.0' },
    versions: {
      '1.0.0': { deprecated: 'use 2.x', engines: { node: '>=14' } },
      '1.1.0': { deprecated: 'use 2.x', engines: { node: '>=14', npm: '>=6' } },
      '1.2.0': { deprecated: false, engines: ['node >= 14'] },
      '1.3.0': { deprecated: '', engines: { node: 14 } },
      '2.0.0': { engines: { node: '>=18' }, scripts: { deprecated: 'no' } },
      '2.1.0-beta.1': { deprecated: 'a mistake', engines: { node: '>=20' } },
      '2.1.0': null,
    },
  },
  tagWithoutVersion: { 'dist-tags': { latest: '3.0.0' }, versions: { '1.0.0': {} } },
  tagThatIsNoVersion: { 'dist-tags': { latest: 'newest' }, versions: { '1.0.0': {}, newest: {} } },
  tagThatIsNoText: { 'dist-tags': { latest: 1 }, versions: { '1.0.0': {} } },
  tagWithBuildMetadata: {
    'dist-tags': { latest: '1.0.0+build.1' },
    versions: { '1.0.0+build.1': {}, '1.0.0': {} },
  },
  textTags: { 'dist-tags': 'latest', versions: { '1.0.0': {} } },
  nullTags: { 'dist-tags': null, versions: { '1.0.0': {} } },
  semverEdges: {
    versions: {
      'v2.0.0-beta': {},
      '2.0.0-x.7.z.92': {},
      '2.0.0-x.7.z.10': {},
      '1.0.0-alpha.beta': {},
      '1.0.0-01': {},
      '1.0.0-0a': {},
      '1.0.0-a..b': {},
      ' 3.0.0-a ': {},
      '1.0.0': { deprecated: '   ', engines: { node: String.fromCharCode(0xa0) } },
    },
  },
  unreadableVersions: {
    versions: Object.fromEntries(
      [
        ...['010.0.0', '2.00.0', '2.0.01', '1.0.9007199254740992', '1.0.90071992547409910'],
        ...['1.0.9007199254740991', '0.0.0', '1.0.0', '00.0.0-beta.1'],
      ].map((version) => [version, { deprecated: version, engines: { node: version } }])
    ),
  },
  unreadableVersionsOnly: { versions: { '010.0.0': {} } },
  interleavedNotes: {
    versions: Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        `1.${i}.0${i % 7 ? '' : '-rc.1'}`,
        {
          ...(i % 3 ? { deprecated: `use ${i % 2}` } : {}),
          ...(i % 5 ? { engines: { node: `>=${i % 4}` } } : {}),
        },
      ])
    ),
  },
  // JSON text, because an object literal takes `__proto__` for something else.
  namesOfObjectMembers: JSON.parse(
    `{"dist-tags":{"latest":"1.0.0-toString.1","__proto__":"1.0.0"},"versions":{${[
      '1.0.0-constructor.1',
      '1.0.0-toString.1',
      '1.0.0-hasOwnProperty.1',
      '1.0.0-__proto__.1',
      'constructor',
      'toString',
      'hasOwnProperty',
      '__proto__',
    ]
      .map((key) => `"${key}":{"deprecated":"${key}","engines":{"node":"${key}","__proto__":1}}`)
      .join()}}}`
  ),
  tagNamedLikeAnObjectMember: {
    'dist-tags': { latest: 'constructor' },
    versions: { '1.0.0': {} },
  },
  unicode: {
    versions: {
      '1.2.3': { deprecated: `use "y" ${String.fromCodePoint(0x2028, 0x1f600, 0x1)}` },
    },
  },
  changed: { modified: '2026-01-02T03:04:05.000Z', versions: { '1.0.0': {} } },
  changedEscaped: { modified: 'é \u2028 "x"', versions: { '1.0.0': {} } },
  changedNoText: { modified: 1700000000000, versions: { '1.0.0': {} } },
  changedNull: { modified: null, versions: { '1.0.0': {} } },
  changedObject: { modified: { at: 'x' }, versions: {} },
  // The full document has it under `time`, not here.
  changedInTime: { time: { modified: '2026-01-02T03:04:05.000Z' }, versions: { '1.0.0': {} } },
  // What the full document has on top: publish times, of which only those of listed versions count.
  published: {
    time: {
      created: '2020-01-01T00:00:00.000Z',
      modified: '2024-01-01T00:00:00.000Z',
      '1.0.0': '2020-01-01T00:00:00.000Z',
      '2.0.0': '2021-01-01T00:00:00.000Z',
      '2.1.0-rc.1': '2022-01-01T00:00:00.000Z',
      // Unpublished: there is a time and no version.
      '1.5.0': '2020-06-01T00:00:00.000Z',
      unpublished: { time: 'x', versions: ['1.5.0'] },
    },
    'dist-tags': { latest: '2.0.0' },
    versions: { '1.0.0': {}, '2.1.0-rc.1': {}, '2.0.0': {}, 'not-a-version': {} },
  },
  publishedInPart: { time: { '1.0.0': 'é \u2028 "x"' }, versions: { '1.0.0': {}, '2.0.0': {} } },
  timesThatAreNoText: {
    time: { '1.0.0': 1, '1.1.0': null, '1.2.0': {}, '1.3.0': ['x'], '1.4.0': true, '1.5.0': '' },
    versions: Object.fromEntries(
      ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0'].map((version) => [version, {}])
    ),
  },
  noTimeOfAListedVersion: { time: { created: 'x', '9.0.0': 'y' }, versions: { '1.0.0': {} } },
  emptyTime: { time: {}, versions: { '1.0.0': {} } },
  nullTime: { time: null, versions: { '1.0.0': {} } },
  numberTime: { time: 7, versions: { '1.0.0': {} } },
  textTime: { time: '1.0.0', versions: { '1.0.0': {} } },
  trueTime: { time: true, versions: { '1.0.0': {} } },
  arrayTime: { time: ['2020-01-01'], versions: { '1.0.0': {} } },
  timeAndNoVersions: { time: { '1.0.0': 'x' } },
  noVersions: { name: 'x' },
  nullVersions: { versions: null },
  arrayVersions: { versions: [1, 2] },
}

// What no object literal can say: a key twice, and half a surrogate pair.
const texts: Record<string, string> = {
  timeTwice: '{"time":{"1.0.0":"a"},"versions":{"1.0.0":{}},"time":{"1.0.0":"b"}}',
  timeTwiceTheLastNoObject: '{"time":{"1.0.0":"a"},"versions":{"1.0.0":{}},"time":null}',
  versionTimedTwice:
    '{"time":{"1.0.0":"a","2.0.0":"b","1.0.0":"c"},"versions":{"1.0.0":{},"2.0.0":{}}}',
  versionTimedTwiceTheLastNoText: '{"time":{"1.0.0":"a","1.0.0":1},"versions":{"1.0.0":{}}}',
  escapedVersionInTime: '{"time":{"\\u0031.0.0":"a"},"versions":{"1.0.0":{}}}',
  halfAPairAsAKeyInTime: '{"time":{"\\ud800":"x","1.0.0":"a"},"versions":{"1.0.0":{}}}',
}

// Random documents around the publish times: any version may lack one, have something else
// there, or have it for a version that is gone.
const random = (() => {
  let state = 20261229
  return (n: number) => {
    state = (state * 48271) % 0x7fffffff
    return state % n
  }
})()
const someVersion = () => `1.${random(3)}.${random(2)}${['', '', '', '-rc.1', '+b'][random(5)]}`
const someValue = () =>
  ['"2020-01-01T00:00:00.000Z"', '"x"', '""', 'null', '3', '{}', '[]', 'false'][random(8)]
for (let i = 0; i < 200; i++) {
  const versions = Array.from({ length: random(8) }, () => `"${someVersion()}":{}`)
  const times = Array.from({ length: random(10) }, () => `"${someVersion()}":${someValue()}`)
  const time = random(8) ? `{${times.join()}}` : someValue()
  texts[`random${i}`] = `{"time":${time},"versions":{${versions.join()}}}`
}

const encodings: Record<string, (body: Buffer) => Buffer> = {
  '': (body) => body,
  gzip: (body) => gzipSync(body),
  deflate: (body) => deflateSync(body),
  br: (body) => brotliCompressSync(body),
}

const tmp = mkdtempSync(join(tmpdir(), 'inup-rust-parity-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

// The range and patch targets are found by a binary search, so this is what everything rests on.
describe('the lists of versions are the newest first', () => {
  // In no order, with some that semver can't read between them.
  const numbers = Array.from({ length: 300 }, (_, i) => (i * 7919) % 300)
  const keys = numbers.flatMap((n) => [
    `${n % 4}.${n % 25}.${n % 3}`,
    `${n % 3}.0.0-${['alpha', 'beta', 'rc'][n % 3]}.${n}`,
    `1.0.0-canary.${n % 5}+${n}`,
    ...(n % 50 ? [] : ['not-a-version', `0${n}.1.0`, `1.${n}`, `2.0.9007199254740992${n}`]),
  ])
  const text = JSON.stringify({ versions: Object.fromEntries(keys.map((key) => [key, {}])) })

  const expectSorted = ({
    allVersions,
    prereleaseVersions = [],
  }: ReturnType<typeof parseVersions>) => {
    for (const list of [allVersions, prereleaseVersions]) {
      expect(list.length).toBeGreaterThan(100)
      expect(list.filter((version) => !semver.valid(version))).toEqual([])
      expect(list.filter((version, i) => i > 0 && semver.gt(version, list[i - 1]))).toEqual([])
    }
  }

  it('out of the registry document, and out of the cache entry written from it', () => {
    setEtagCacheRoot(join(tmp, 'sorted'))
    setEtagCacheEnabled(true)
    const parsed = parseVersions(text)
    expectSorted(parsed)
    writeEtag('sorted', 'W/"1"', parsed)
    expectSorted(readEtag('sorted')!.data)
    setEtagCacheRoot(null)
    setEtagCacheEnabled(false)
  })

  it.skipIf(!built && !required)('out of the native core, and out of its cache entry', async () => {
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ load: testRequire, download: async () => 'unused' })
    const file = join(tmp, 'sorted-native.json')
    const result = await packumentDecoder()!({
      raw: Buffer.from(text),
      encoding: '',
      cache: { file, etag: 'W/"1"' },
    })
    expectSorted(result)
    expectSorted(JSON.parse(readFileSync(file, 'utf8')).data)
    configureNativeCore({ enabled: false })
    setRustCoreEnvironment(null)
  })
})

describe.skipIf(!built && !required)('native core parity', () => {
  afterAll(() => {
    configureNativeCore({ enabled: false })
    setRustCoreEnvironment(null)
  })

  const decoder = () => {
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ load: testRequire, download: async () => 'unused' })
    expect(activeCore()).toBe('native')
    const decode = packumentDecoder()
    if (!decode) throw new Error('native core failed to load')
    return decode
  }

  for (const [name, doc] of Object.entries(packuments)) {
    it(`matches parseVersions and writeEtag for ${name}`, async () => {
      const body = Buffer.from(JSON.stringify(doc))
      const expected = parseVersions(body.toString('utf8'))
      for (const [encoding, compress] of Object.entries(encodings)) {
        const cacheFile = join(tmp, `${name}-${encoding || 'identity'}.json`)
        const etag = `W/"${name}\\"${encoding}"`
        const result = await decoder()({
          raw: compress(body),
          encoding,
          cache: { file: cacheFile, etag },
        })
        expect(result).toEqual(expected)
        expect(readFileSync(cacheFile, 'utf8')).toBe(JSON.stringify({ etag, data: expected }))
      }
    })
  }

  it('matches parseVersions and writeEtag for text that repeats keys or breaks a pair', async () => {
    const decode = decoder()
    let timed = 0
    for (const [name, text] of Object.entries(texts)) {
      const expected = parseVersions(text)
      const file = join(tmp, `${name}.json`)
      const result = await decode({
        raw: Buffer.from(text),
        encoding: '',
        cache: { file, etag: 'e' },
      })
      expect(result, text).toEqual(expected)
      expect(readFileSync(file, 'utf8'), text).toBe(JSON.stringify({ etag: 'e', data: expected }))
      if (expected.publishTimes) timed++
    }
    expect(timed).toBeGreaterThan(30)
  })

  it('keeps the other publish times when one is half a surrogate pair', async () => {
    const text = '{"time":{"1.0.0":"\\ud800","2.0.0":"b"},"versions":{"1.0.0":{},"2.0.0":{}}}'
    const result = await decoder()({ raw: Buffer.from(text), encoding: '', cache: null })
    // Neither is a date to anything that reads it: the one that is stays as it was.
    expect(result.publishTimes?.['2.0.0']).toBe('b')
    expect(Object.keys(result.publishTimes ?? {})).toEqual(['2.0.0', '1.0.0'])
    expect(Date.parse(result.publishTimes?.['1.0.0'] ?? '')).toBeNaN()
  })

  it('rejects bodies the TypeScript decoder would reject', async () => {
    await expect(
      decoder()({ raw: Buffer.from('{"versions":'), encoding: '', cache: null })
    ).rejects.toThrow()
    await expect(
      decoder()({ raw: Buffer.from('not brotli'), encoding: 'br', cache: null })
    ).rejects.toThrow()
  })
})
