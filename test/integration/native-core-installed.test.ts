import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ request: vi.fn(), settings: '' }))
vi.mock('env-paths', () => ({
  default: () => ({ config: join(mocks.settings, 'config'), cache: join(mocks.settings, 'cache') }),
}))
vi.mock('../../src/shared/http/http-request', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/http/http-request')>()),
  httpRequest: mocks.request,
}))

import { program } from '../../src/cli'
import { setEtagCacheRoot } from '../../src/shared/http/etag-store'
import { sha512Integrity } from '../../src/shared/registry/native-download'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import {
  CORE_ABI_VERSION,
  configureNativeCore,
  setRustCoreEnvironment,
} from '../../src/shared/registry/rust-core'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'

const VERSIONS = {
  'dist-tags': { latest: '2.0.0' },
  versions: { '1.0.0': {}, '1.1.0': {}, '2.0.0': {} },
}

/**
 * inup as npm, pnpm, Yarn and Bun install it: with the native core for the platform next to it. The
 * real CLI and the real loader; the core is a stand-in that answers in place of the registry, and so
 * is what the TypeScript transport asks.
 */
describe('a scripted run of an inup that was installed with its native core', () => {
  let root: string
  let file: string
  let restoreNpmConfig: () => void
  const originalExitCode = process.exitCode
  const fetchPackument = vi.fn(async (_request: { url: string }) => ({
    kind: 'success',
    dataJson: JSON.stringify({
      latestVersion: '2.0.0',
      allVersions: ['2.0.0', '1.1.0', '1.0.0'],
      prereleaseVersions: [],
      latestTag: '2.0.0',
    }),
    revalidated: false,
    bytes: 100,
    latencyMs: 5,
    status: 200,
  }))
  const load = vi.fn((id: string) => {
    if (id !== file) throw new Error('Cannot find module')
    return {
      abiVersion: () => CORE_ABI_VERSION,
      decodePackument: vi.fn(),
      cancelFetch: vi.fn(),
      takeReceivedBytes: () => 0,
      fetchPackument,
    }
  })
  const download = vi.fn(async () => 'unused')

  const report = async (...args: string[]) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const option of program.options) {
      program.setOptionValue(option.attributeName(), option.defaultValue)
    }
    await program.parseAsync(['--json', ...args, '--dir', join(root, 'project'), '--no-audit'], {
      from: 'user',
    })
    const printed = log.mock.calls.join('\n')
    log.mockRestore()
    return JSON.parse(printed)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }))
    mocks.request.mockImplementation(async () => ({
      statusCode: 200,
      headers: {},
      body: Object.assign(Readable.from([Buffer.from(JSON.stringify(VERSIONS))]), {
        dump: async () => {},
      }),
    }))
    root = mkdtempSync(join(tmpdir(), 'inup-with-core-'))
    mocks.settings = join(root, 'settings')
    restoreNpmConfig = isolateNpmConfig(root)
    setEtagCacheRoot(join(root, 'etags'))
    clearPackageCache()
    clearRegistryTargetCache()
    mkdirSync(join(root, 'project'))
    writeFileSync(
      join(root, 'project', 'package.json'),
      '{ "dependencies": { "some-package": "^1.0.0" } }\n'
    )
    file = join(root, 'inup.darwin-arm64.node')
    writeFileSync(file, 'the released core')
    setRustCoreEnvironment({
      host: { platform: 'darwin', arch: 'arm64', isMusl: false },
      installed: () => file,
      load,
      cacheRoot: join(root, 'cache'),
      version: '9.9.9',
      download,
      pins: { 'darwin-arm64': sha512Integrity(Buffer.from('the released core')) },
    })
  })

  afterEach(() => {
    configureNativeCore({ enabled: false })
    setRustCoreEnvironment(null)
    setEtagCacheRoot(null)
    clearPackageCache()
    clearRegistryTargetCache()
    restoreNpmConfig()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  it('looks packages up with it the first time already, and downloads nothing', async () => {
    const { outdated } = await report()

    expect(outdated).toMatchObject([{ name: 'some-package', latest: '2.0.0' }])
    expect(fetchPackument).toHaveBeenCalledTimes(1)
    expect(fetchPackument.mock.calls[0][0].url).toMatch(/\/some-package$/)
    expect(mocks.request).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it.each([
    ['is not the released one', () => writeFileSync(file, 'something else'), []],
    ['is turned off', () => {}, ['--no-native']],
  ])('does not run it when it %s', async (_, prepare, args) => {
    prepare()
    const before = readFileSync(file)
    const { outdated } = await report(...args)

    expect(outdated).toMatchObject([{ name: 'some-package', latest: '2.0.0' }])
    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(load).not.toHaveBeenCalledWith(file)
    expect(fetchPackument).not.toHaveBeenCalled()
    expect(readFileSync(file)).toEqual(before)
  })
})
