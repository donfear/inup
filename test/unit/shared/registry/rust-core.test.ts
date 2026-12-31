import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { debugLog } from '../../../../src/shared/debug-logger'
import { nativeCoreFile, sha512Integrity } from '../../../../src/shared/registry/native-download'
import {
  activeCore,
  CORE_ABI_VERSION,
  configureNativeCore,
  detectHost,
  followingRequestId,
  type HostInfo,
  installedAddon,
  nativeAbi,
  nativeCoreDownload,
  nativeTransport,
  type PackumentDecodeRequest,
  packageRoot,
  packumentDecoder,
  setRustCoreEnvironment,
} from '../../../../src/shared/registry/rust-core'

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')

const raw = Buffer.from('body')
const parsed = {
  latestVersion: '2.0.0',
  allVersions: ['2.0.0', '1.0.0'],
  prereleaseVersions: ['2.0.0-rc.1'],
}

const request = (cache: PackumentDecodeRequest['cache'] = null): PackumentDecodeRequest => ({
  raw,
  encoding: 'br',
  cache,
})

const MAC: HostInfo = { platform: 'darwin', arch: 'arm64', isMusl: false }

const fakeAddon = (overrides: Record<string, unknown> = {}) => ({
  abiVersion: () => CORE_ABI_VERSION,
  decodePackument: vi.fn(async () =>
    JSON.stringify({ ...parsed, latestTag: '1.0.0', deprecations: null })
  ),
  ...overrides,
})

const DEV_BUILD = /native[/\\]out[/\\]inup\.darwin-arm64\.node$/

/** The addon released with this (pretend) inup, and its pinned hash. */
const RELEASED = Buffer.from('released addon bytes')
const PINS = { 'darwin-arm64': sha512Integrity(RELEASED) }

let cacheRoot = ''
const cachedFile = () => nativeCoreFile(cacheRoot, '9.9.9', 'darwin-arm64')

/** Put `content` where an earlier run's download would have cached the addon. */
const cacheAddon = (content: Buffer | string = RELEASED) => {
  mkdirSync(dirname(cachedFile()), { recursive: true })
  writeFileSync(cachedFile(), content)
}

/** Opt in and load addons through `load`, with a stubbed download. */
const useAddon = (
  load: (id: string) => unknown,
  download = vi.fn(async (_options: unknown) => cachedFile()),
  pins: Record<string, string> = PINS
) => {
  configureNativeCore({ enabled: true })
  setRustCoreEnvironment({ host: MAC, load, cacheRoot, version: '9.9.9', download, pins })
  return download
}

/** Loads fail for the dev build and succeed for anything else. */
const cachedOnly = () =>
  vi.fn((id: string) => {
    if (DEV_BUILD.test(id)) throw new Error('Cannot find module')
    return fakeAddon()
  })

beforeEach(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'inup-rust-core-'))
})

afterEach(() => {
  configureNativeCore({ enabled: false })
  setRustCoreEnvironment(null)
  vi.restoreAllMocks()
  rmSync(cacheRoot, { recursive: true, force: true })
})

describe('nativeAbi', () => {
  it.each([
    ['darwin', 'arm64', false, 'darwin-arm64'],
    ['darwin', 'x64', false, 'darwin-x64'],
    ['win32', 'x64', false, 'win32-x64-msvc'],
    ['win32', 'arm64', false, 'win32-arm64-msvc'],
    ['linux', 'x64', false, 'linux-x64-gnu'],
    ['linux', 'arm64', false, 'linux-arm64-gnu'],
    ['linux', 'x64', true, 'linux-x64-musl'],
    ['linux', 'arm64', true, 'linux-arm64-musl'],
  ] as const)('%s/%s musl=%s → %s', (platform, arch, isMusl, abi) => {
    expect(nativeAbi({ platform, arch, isMusl })).toBe(abi)
  })

  it.each([
    ['freebsd', 'x64'],
    ['linux', 'ia32'],
    ['win32', 'ia32'],
    ['darwin', 'ppc64'],
    ['android', 'arm64'],
  ] as const)('has no prebuilt addon for %s/%s', (platform, arch) => {
    expect(nativeAbi({ platform, arch, isMusl: false })).toBeNull()
  })
})

describe('detectHost', () => {
  it('defaults to the running process', () => {
    const host = detectHost()
    expect(host.platform).toBe(process.platform)
    expect(host.arch).toBe(process.arch)
  })

  it('treats Linux without a glibc runtime version as musl', () => {
    const linux = (report: unknown) => detectHost({ platform: 'linux', getReport: () => report })
    expect(linux({ header: { glibcVersionRuntime: '2.39' } }).isMusl).toBe(false)
    expect(linux({ header: {} }).isMusl).toBe(true)
    expect(linux(undefined).isMusl).toBe(true)
  })

  it('reads the real process report on Linux', () => {
    // Runs the default report reader on every OS (process.report exists
    // everywhere), so coverage does not depend on the machine running it.
    const host = detectHost({ platform: 'linux', arch: 'x64' })
    expect(typeof host.isMusl).toBe('boolean')
    expect(process.report.excludeNetwork).toBe(true)
  })

  it('never inspects libc outside Linux', () => {
    const getReport = vi.fn()
    expect(detectHost({ platform: 'darwin', getReport }).isMusl).toBe(false)
    expect(getReport).not.toHaveBeenCalled()
  })
})

describe('packageRoot', () => {
  const root = resolve('/pkg')
  const only =
    (...dirs: string[]) =>
    (path: string) =>
      dirs.some((dir) => path === join(dir, 'package.json'))

  it('finds the repository root from the module, tsc output and bundle directories', () => {
    for (const dir of ['src/shared/registry', 'dist/shared/registry', 'dist']) {
      expect(packageRoot(join(REPO_ROOT, dir))).toBe(REPO_ROOT)
    }
  })

  it('stops at the nearest package.json', () => {
    const exists = only(root, join(root, 'node_modules', 'inup'))
    expect(packageRoot(join(root, 'node_modules', 'inup', 'dist'), exists)).toBe(
      join(root, 'node_modules', 'inup')
    )
    expect(packageRoot(root, exists)).toBe(root)
  })

  it('falls back to the directory itself when no package.json is above it', () => {
    const dir = join(root, 'dist')
    expect(packageRoot(dir, () => false)).toBe(dir)
  })
})

describe('core selection', () => {
  it('is off by default and never loads or downloads anything', () => {
    const load = vi.fn()
    const download = vi.fn()
    setRustCoreEnvironment({ host: MAC, load, download })
    expect(activeCore()).toBe('js')
    expect(nativeTransport()).toBeNull()
    expect(load).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(nativeCoreDownload()).toBeNull()
  })

  it('prefers a local dev build when opted in', () => {
    const load = vi.fn((_id: string) => fakeAddon())
    const download = useAddon(load)
    expect(activeCore()).toBe('native')
    expect(load.mock.calls.map(([id]) => id)).toEqual([
      join(REPO_ROOT, 'native', 'out', 'inup.darwin-arm64.node'),
    ])
    expect(download).not.toHaveBeenCalled()
  })

  it('uses the addon cached by an earlier run once it matches the pinned hash', () => {
    cacheAddon()
    const load = cachedOnly()
    const download = useAddon(load)
    expect(activeCore()).toBe('native')
    expect(load.mock.calls[1][0]).toBe(cachedFile())
    expect(download).not.toHaveBeenCalled()
  })

  it('deletes and never loads a cached addon that does not match the pinned hash', async () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    cacheAddon('swapped by another process')
    const load = cachedOnly()
    const download = useAddon(load)

    expect(activeCore()).toBe('js')
    expect(load.mock.calls.map(([id]) => id)).toEqual([expect.stringMatching(DEV_BUILD)])
    expect(existsSync(cachedFile())).toBe(false)
    const skipped = info.mock.calls.find(([, message]) =>
      String(message).startsWith('native core not available')
    )
    expect(skipped?.[2]).toContainEqual(
      `${cachedFile()}: does not match the native core released with this inup; deleted`
    )
    // A fresh, verified copy replaces it for the next run.
    await nativeCoreDownload()
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({ integrity: PINS['darwin-arm64'] })
    )
  })

  it('neither loads a cached addon nor downloads one when this build pins none', () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    cacheAddon()
    const load = cachedOnly()
    const download = useAddon(load, undefined, {})

    expect(activeCore()).toBe('js')
    expect(load).toHaveBeenCalledTimes(1)
    expect(download).not.toHaveBeenCalled()
    expect(nativeCoreDownload()).toBeNull()
    // Not ours to judge: another inup of the same version may have pinned it.
    expect(readFileSync(cachedFile())).toEqual(RELEASED)
    expect(info).toHaveBeenCalledWith(
      'rust-core',
      'this inup build pins no native core for darwin-arm64'
    )
  })

  it('downloads in the background when nothing is available, staying on TypeScript this run', async () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    const download = useAddon(() => {
      throw new Error('Cannot find module')
    })

    expect(activeCore()).toBe('js')
    expect(packumentDecoder()).toBeNull()
    await nativeCoreDownload()

    expect(download).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledWith({
      cacheRoot,
      version: '9.9.9',
      abi: 'darwin-arm64',
      integrity: PINS['darwin-arm64'],
    })
    expect(info).toHaveBeenCalledWith(
      'rust-core',
      `native core downloaded to ${cachedFile()}; used from the next run`
    )
  })

  it('stays on TypeScript without downloading when downloads are disallowed', () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    const download = useAddon(() => null)
    configureNativeCore({ enabled: true, download: false })
    expect(activeCore()).toBe('js')
    expect(download).not.toHaveBeenCalled()
    expect(nativeCoreDownload()).toBeNull()
    expect(info).toHaveBeenCalledWith('rust-core', 'native core download skipped for this run')
  })

  it('still loads a cached addon when downloads are disallowed', () => {
    const download = useAddon(() => fakeAddon())
    configureNativeCore({ enabled: true, download: false })
    expect(activeCore()).toBe('native')
    expect(download).not.toHaveBeenCalled()
  })

  it('downloads at most once per process', () => {
    const download = useAddon(() => null)
    activeCore()
    configureNativeCore({ enabled: true })
    activeCore()
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('stays on TypeScript with a warning when the download fails', async () => {
    const warn = vi.spyOn(debugLog, 'warn').mockImplementation(() => {})
    useAddon(
      () => null,
      vi.fn(async () => {
        throw new Error('offline')
      })
    )
    expect(activeCore()).toBe('js')
    await expect(nativeCoreDownload()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      'rust-core',
      'native core download failed, staying on TypeScript',
      expect.any(Error)
    )
  })

  it.each([
    [
      'it cannot be loaded',
      () => {
        throw new Error('dlopen: wrong architecture')
      },
    ],
    ['it throws something other than an Error', () => throwString()],
    // It would leave the latest tag out, and nothing would look wrong.
    [
      'it is from before the latest tag was read',
      () => fakeAddon({ abiVersion: () => 1, decodePackument: async () => parsed }),
    ],
    ['it is from a later ABI', () => fakeAddon({ abiVersion: () => CORE_ABI_VERSION + 1 })],
    ['it predates abiVersion', () => ({ decodePackument: async () => parsed })],
    ['its decodePackument export is missing', () => fakeAddon({ decodePackument: undefined })],
    ['the module is empty', () => null],
  ])('skips an addon when %s', (_label, load) => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    cacheAddon()
    useAddon(load)
    expect(activeCore()).toBe('js')
    const skipped = info.mock.calls.find(([, message]) =>
      String(message).startsWith('native core not available')
    )
    expect(skipped?.[2]).toHaveLength(2)
  })

  it('never loads anything on hosts without a prebuilt addon', () => {
    const warn = vi.spyOn(debugLog, 'warn').mockImplementation(() => {})
    const load = vi.fn()
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ host: { platform: 'freebsd', arch: 'x64', isMusl: false }, load })
    expect(activeCore()).toBe('js')
    expect(load).not.toHaveBeenCalled()
    expect(nativeCoreDownload()).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('resolves once per process and logs the choice', () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    const load = vi.fn((_id: string) => fakeAddon())
    useAddon(load)
    const first = packumentDecoder()
    expect(packumentDecoder()).toBe(first)
    expect(activeCore()).toBe('native')
    expect(load).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledWith(
      'rust-core',
      'native core enabled; registry decoder: native, transport: js'
    )
  })

  it('uses real host detection, require, cache paths and pins by default', () => {
    vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    vi.spyOn(debugLog, 'warn').mockImplementation(() => {})
    const download = vi.fn(async () => '/unused')
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ download })
    // A dev checkout may have native/out built, CI does not: both must resolve cleanly.
    expect(['native', 'js']).toContain(activeCore())
    // Source builds pin no native core, so they never download one.
    expect(download).not.toHaveBeenCalled()
  })
})

describe('the addon that was installed with inup', () => {
  let installedFile = ''
  beforeEach(() => {
    installedFile = join(cacheRoot, 'node_modules', 'inup-darwin-arm64', 'inup.darwin-arm64.node')
  })

  const install = (content: Buffer | string = RELEASED) => {
    mkdirSync(dirname(installedFile), { recursive: true })
    writeFileSync(installedFile, content)
  }
  const useInstalled = (
    options: { load?: (id: string) => unknown; pins?: Record<string, string> } = {}
  ) => {
    const load = vi.fn(options.load ?? cachedOnly())
    const download = vi.fn(async (_options: unknown) => cachedFile())
    const installed = vi.fn((_abi: string): string | null => installedFile)
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({
      host: MAC,
      load,
      cacheRoot,
      version: '9.9.9',
      download,
      installed,
      pins: options.pins ?? PINS,
    })
    const loaded = () => load.mock.calls.map(([id]) => id).filter((id) => !DEV_BUILD.test(id))
    return { load, loaded, download, installed }
  }

  it('is used by the very first run, a scripted one too, without a download', () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    install()
    const { loaded, download, installed } = useInstalled()
    configureNativeCore({ enabled: true, download: false })

    expect(activeCore()).toBe('native')
    expect(installed).toHaveBeenCalledWith('darwin-arm64')
    expect(loaded()).toEqual([installedFile])
    expect(download).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith('rust-core', `native core loaded from ${installedFile}`)
  })

  it('goes before a cached one', () => {
    install()
    cacheAddon()
    const { loaded } = useInstalled()

    expect(activeCore()).toBe('native')
    expect(loaded()).toEqual([installedFile])
  })

  it('is neither loaded nor touched when it is not the released one: the cached one is', () => {
    const warn = vi.spyOn(debugLog, 'warn').mockImplementation(() => {})
    install('something else')
    cacheAddon()
    const { loaded, download } = useInstalled()

    expect(activeCore()).toBe('native')
    expect(loaded()).toEqual([cachedFile()])
    expect(download).not.toHaveBeenCalled()
    // It is the package manager's file.
    expect(readFileSync(installedFile, 'utf8')).toBe('something else')
    expect(warn).toHaveBeenCalledWith(
      'rust-core',
      `${installedFile}: does not match the native core released with this inup`
    )
  })

  it('is not loaded by a build that pins none', () => {
    install()
    const { loaded, download } = useInstalled({ pins: {} })

    expect(activeCore()).toBe('js')
    expect(loaded()).toEqual([])
    expect(download).not.toHaveBeenCalled()
  })

  it.each([
    [
      'cannot be loaded',
      () => {
        throw new Error('dlopen: wrong architecture')
      },
    ],
    ['has another ABI', () => fakeAddon({ abiVersion: () => CORE_ABI_VERSION + 1 })],
  ])('leaves it to the cached one, or to TypeScript, when it %s', (_, broken) => {
    vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    install()
    const { loaded } = useInstalled({
      load: (id) => (id === cachedFile() ? fakeAddon() : broken()),
    })
    configureNativeCore({ enabled: true, download: false })
    expect(activeCore()).toBe('js')
    expect(loaded()).toEqual([installedFile])

    cacheAddon()
    configureNativeCore({ enabled: true, download: false })
    expect(activeCore()).toBe('native')
    expect(loaded().at(-1)).toBe(cachedFile())
  })

  it('is not looked for when the native core is off', () => {
    install()
    const { installed, load } = useInstalled()
    configureNativeCore({ enabled: false })

    expect(activeCore()).toBe('js')
    expect(installed).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
  })
})

describe('installedAddon', () => {
  let root: string
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-installed-')))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const packageAt = (dir: string, name: string, file?: string) => {
    mkdirSync(join(root, dir, name), { recursive: true })
    writeFileSync(join(root, dir, name, 'package.json'), JSON.stringify({ name, main: file }))
    if (file) writeFileSync(join(root, dir, name, file), '')
    return join(root, dir, name)
  }

  it('finds the package beside inup, as npm, Bun and pnpm lay it out', () => {
    const inup = packageAt('node_modules', 'inup')
    const core = packageAt('node_modules', 'inup-darwin-arm64', 'inup.darwin-arm64.node')

    expect(installedAddon('darwin-arm64', inup)).toBe(join(core, 'inup.darwin-arm64.node'))
  })

  it('finds it under the name that Windows packages have', () => {
    const inup = packageAt('node_modules', 'inup')
    const core = packageAt('node_modules', 'inup-windows-x64', 'inup.win32-x64-msvc.node')

    expect(installedAddon('win32-x64-msvc', inup)).toBe(join(core, 'inup.win32-x64-msvc.node'))
  })

  it('finds none that only the scanned project has', () => {
    const inup = packageAt('npx/node_modules', 'inup')
    packageAt('project/node_modules', 'inup-darwin-arm64', 'inup.darwin-arm64.node')
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'))

    expect(installedAddon('darwin-arm64', inup)).toBeNull()
  })

  it('finds none in this repository, which declares none', () => {
    expect(installedAddon('darwin-arm64')).toBeNull()
  })
})

describe('Bun as the runtime', () => {
  // Bun 1.1 ends a run while the core's answers are still on their way, with exit code 0.
  it.each(['1.1.13', '1.1.45', '1.2.0-canary.3'])('%s gets no native core', (bun) => {
    const warn = vi.spyOn(debugLog, 'warn').mockImplementation(() => {})
    const load = vi.fn()
    const download = vi.fn()
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ host: { ...MAC, bun }, load, download, pins: PINS })

    expect(activeCore()).toBe('js')
    expect(load).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('rust-core', `no native core on Bun ${bun}: it needs 1.2.0`)
  })

  it.each(['1.2.0', '1.5.0'])('%s gets it', (bun) => {
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ host: { ...MAC, bun }, load: () => fakeAddon() })

    expect(activeCore()).toBe('native')
  })

  it('is known from the process', () => {
    expect(detectHost({ platform: 'darwin' }).bun).toBe(process.versions.bun)
    expect(detectHost({ platform: 'darwin', bun: '1.1.13' }).bun).toBe('1.1.13')
  })
})

describe('native decoder', () => {
  const decoderWith = (decodePackument: (...args: unknown[]) => Promise<unknown>) => {
    useAddon(() => fakeAddon({ decodePackument }))
    const decoder = packumentDecoder()
    if (!decoder) throw new Error('expected the native decoder')
    return decoder
  }

  it('passes the cache target through and maps Rust None (null) to undefined', async () => {
    const engines = [{ text: '>=20', runs: [[0, 1]] }]
    const modified = '2026-01-02T03:04:05.000Z'
    const publishTimes = { '1.0.0': modified }
    const decode = vi.fn(async () => JSON.stringify({ ...parsed, engines, modified, publishTimes }))
    const decoder = decoderWith(decode)

    const result = await decoder(request({ file: '/cache/entry.json', etag: 'W/"1"' }))
    expect(decode).toHaveBeenCalledWith(raw, 'br', '/cache/entry.json', 'W/"1"')
    expect(result).toEqual({
      ...parsed,
      latestTag: undefined,
      deprecations: undefined,
      engines,
      modified,
      publishTimes,
    })
    expect(Object.keys(result)).toEqual([
      'latestVersion',
      'allVersions',
      'prereleaseVersions',
      'latestTag',
      'deprecations',
      'engines',
      'modified',
      'publishTimes',
    ])

    await decoder(request())
    expect(decode).toHaveBeenLastCalledWith(raw, 'br', null, null)
  })

  it('keeps the latest tag and the notes that are there', async () => {
    const deprecations = [{ text: 'use 3.x', runs: [[0, 1]] }]
    const decoder = decoderWith(async () =>
      JSON.stringify({
        ...parsed,
        latestTag: '1.0.0',
        deprecations,
        engines: null,
        modified: null,
      })
    )
    expect(await decoder(request())).toEqual({
      ...parsed,
      latestTag: '1.0.0',
      deprecations,
      engines: undefined,
      modified: undefined,
    })
  })

  it('propagates decode failures to the caller', async () => {
    const decoder = decoderWith(async () => {
      throw new Error('invalid packument JSON')
    })
    await expect(decoder(request())).rejects.toThrow('invalid packument JSON')
  })
})

function throwString(): never {
  throw 'not an Error object'
}

describe('native transport', () => {
  const transportAddon = (overrides: Record<string, unknown> = {}) =>
    fakeAddon({
      fetchPackument: vi.fn(async (request: { requestId: number }) => ({
        kind: 'success',
        requestId: request.requestId,
      })),
      cancelFetch: vi.fn(),
      takeReceivedBytes: vi.fn(() => 512),
      ...overrides,
    })

  const transportWith = (addon: ReturnType<typeof transportAddon>) => {
    useAddon(() => addon)
    const transport = nativeTransport()
    if (!transport) throw new Error('expected the native transport')
    return transport
  }

  it('is available only when the addon exports the whole transport', () => {
    const info = vi.spyOn(debugLog, 'info').mockImplementation(() => {})
    useAddon(() => transportAddon())
    expect(nativeTransport()).not.toBeNull()
    expect(info).toHaveBeenCalledWith(
      'rust-core',
      'native core enabled; registry decoder: native, transport: native'
    )

    for (const missing of ['fetchPackument', 'cancelFetch', 'takeReceivedBytes']) {
      useAddon(() => transportAddon({ [missing]: undefined }))
      expect(nativeTransport()).toBeNull()
      expect(activeCore()).toBe('native')
    }

    useAddon(() => transportAddon())
    configureNativeCore({ enabled: false })
    expect(nativeTransport()).toBeNull()
  })

  it('forwards the request with a fresh id and passes byte counts through', async () => {
    const addon = transportAddon()
    const transport = transportWith(addon)
    const request = { url: 'https://registry.npmjs.org/a', cacheFile: null }

    await transport.fetch(request)
    await transport.fetch(request)

    const ids = addon.fetchPackument.mock.calls.map(([r]) => r.requestId)
    expect(ids[1]).toBe(ids[0] + 1)
    // Null fields are left out: napi maps absent fields to None but rejects null.
    expect(addon.fetchPackument.mock.calls[0][0]).toEqual({ url: request.url, requestId: ids[0] })

    await transport.fetch({
      url: 'https://registry.npmjs.org/b',
      authorization: 'Bearer t',
      cacheFile: '/cache/b.json',
      fullMetadata: true,
      headersTimeoutMs: 100,
    })
    expect(addon.fetchPackument.mock.calls[2][0]).toEqual({
      url: 'https://registry.npmjs.org/b',
      requestId: ids[1] + 1,
      authorization: 'Bearer t',
      cacheFile: '/cache/b.json',
      fullMetadata: true,
      headersTimeoutMs: 100,
    })
    expect(transport.takeReceivedBytes()).toBe(512)
  })

  it('has no range requests with a core that knows none', () => {
    expect(transportWith(transportAddon()).fetchTail).toBeUndefined()
  })

  it('forwards a range request, leaving out what has no value, and cancels it', async () => {
    const fetchTail = vi.fn(async (_request: { requestId: number }) => ({ kind: 'end' }))
    const addon = transportAddon({ fetchTail })
    const transport = transportWith(addon)

    await transport.fetchTail?.({ url: 'u', bytes: 5 })
    await transport.fetchTail?.(
      { url: 'u', bytes: 6, authorization: 'Bearer t', headersTimeoutMs: 100 },
      AbortSignal.abort()
    )

    const [first, second] = fetchTail.mock.calls.map(([request]) => request)
    expect(first).toEqual({ url: 'u', bytes: 5, requestId: first.requestId })
    expect(second).toEqual({
      url: 'u',
      bytes: 6,
      requestId: first.requestId + 1,
      authorization: 'Bearer t',
      headersTimeoutMs: 100,
    })
    expect(addon.cancelFetch.mock.calls).toEqual([[second.requestId]])
  })

  it('cancels the native request when the signal aborts, then stops listening', async () => {
    let finish: (value: unknown) => void = () => {}
    const addon = transportAddon({
      fetchPackument: vi.fn(
        (request: { requestId: number }) =>
          new Promise((resolve) => {
            finish = () => resolve({ kind: 'cancelled', requestId: request.requestId })
          })
      ),
    })
    const transport = transportWith(addon)
    const controller = new AbortController()
    const removed = vi.spyOn(controller.signal, 'removeEventListener')

    const pending = transport.fetch({ url: 'u', cacheFile: null }, controller.signal)
    controller.abort()
    finish(undefined)
    await pending

    const id = addon.fetchPackument.mock.calls[0][0].requestId
    expect(addon.cancelFetch).toHaveBeenCalledWith(id)
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('cancels immediately when the signal is already aborted', async () => {
    const addon = transportAddon()
    const transport = transportWith(addon)
    await transport.fetch({ url: 'u', cacheFile: null }, AbortSignal.abort())
    expect(addon.cancelFetch).toHaveBeenCalledTimes(1)
  })

  it('does not cancel requests that finish normally', async () => {
    const addon = transportAddon()
    const transport = transportWith(addon)
    await transport.fetch({ url: 'u', cacheFile: null }, new AbortController().signal)
    expect(addon.cancelFetch).not.toHaveBeenCalled()
  })

  it('wraps request ids before they leave the u32 range', () => {
    expect(followingRequestId(1)).toBe(2)
    expect(followingRequestId(0xffff_fffd)).toBe(0xffff_fffe)
    expect(followingRequestId(0xffff_fffe)).toBe(1)
  })
})
