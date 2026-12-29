import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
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
  noVersions: { name: 'x' },
  nullVersions: { versions: null },
  arrayVersions: { versions: [1, 2] },
}

const encodings: Record<string, (body: Buffer) => Buffer> = {
  '': (body) => body,
  gzip: (body) => gzipSync(body),
  deflate: (body) => deflateSync(body),
  br: (body) => brotliCompressSync(body),
}

const tmp = mkdtempSync(join(tmpdir(), 'inup-rust-parity-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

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

  it('rejects bodies the TypeScript decoder would reject', async () => {
    await expect(
      decoder()({ raw: Buffer.from('{"versions":'), encoding: '', cache: null })
    ).rejects.toThrow()
    await expect(
      decoder()({ raw: Buffer.from('not brotli'), encoding: 'br', cache: null })
    ).rejects.toThrow()
  })
})
