import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import envPaths from 'env-paths'
import { lt } from 'semver'
import { PACKAGE_NAME, PACKAGE_VERSION } from '../config'
import { debugLog } from '../debug-logger'
import type { ParsedVersions, VersionNote } from '../versions'
import {
  downloadNativeCore,
  nativeCoreFile,
  nativePackageName,
  sha512Integrity,
} from './native-download'
import { NATIVE_INTEGRITY } from './native-integrity'

/**
 * Optional Rust implementation of the registry hot path, prebuilt per platform
 * as per-platform npm packages (`inup-darwin-arm64`, `inup-windows-x64`, …).
 * See native/README.md.
 *
 * The CLI turns it on unless the user opts out (`--no-native` or
 * `"native": false` in the config file); nothing native loads until then. When on,
 * resolution happens once per process:
 * 1. a local `pnpm native:build` output (source checkouts)
 * 2. the platform package installed together with inup, if its addon matches
 *    the hash pinned in this release (native-integrity.ts). A released inup
 *    lists the packages as optional dependencies, so most installs have it
 * 3. the addon cached by an earlier run, if it still matches the pinned hash;
 *    a mismatching file is deleted
 * 4. none of them: this run uses TypeScript while the addon for this platform
 *    is downloaded (verified against the registry's sha512 and the pinned
 *    hash) for the next run, unless the caller disallowed downloads for this
 *    process. Builds that pin no addon for the platform never download.
 *
 * Two capabilities, each optional in an addon:
 * - transport: a whole registry attempt off the JS thread — `nativeTransport()`
 * - decoder: decode a body the TypeScript transport fetched — `packumentDecoder()`
 *
 * Nothing here throws: a missing, foreign or incompatible addon, or a failed
 * download, only leaves a debug-log warning.
 */

/** Must equal inup_core::ABI_VERSION in native/core/src/lib.rs. */
export const CORE_ABI_VERSION = 3

/** Older ones end the run, with exit code 0, while the addon still works on an answer. */
const OLDEST_BUN = '1.2.0'

export type CoreName = 'native' | 'js'

export interface PackumentDecodeRequest {
  raw: Buffer
  /** Lower-cased content-encoding; '' when absent. */
  encoding: string
  /** Where to persist the ETag cache entry, or null to skip it. */
  cache: { file: string; etag: string } | null
}

export type PackumentDecoder = (request: PackumentDecodeRequest) => Promise<ParsedVersions>

export interface HostInfo {
  platform: NodeJS.Platform
  arch: string
  /** Linux only: true on musl (Alpine), false on glibc. */
  isMusl: boolean
  /** Bun's version when it is the runtime. */
  bun?: string
}

/** The version data the addon hands over as JSON text; what Rust has none of is left out. */
export interface RawParsed {
  latestVersion: string
  allVersions: string[]
  prereleaseVersions: string[]
  latestTag?: string | null
  deprecations?: VersionNote[] | null
  engines?: VersionNote[] | null
  modified?: string | null
  publishTimes?: Record<string, string> | null
}

/** One native registry attempt, as `fetchPackument` reports it. */
export interface NativeFetchOutcome {
  kind: 'success' | 'not-found' | 'retryable' | 'congested' | 'transient' | 'cancelled' | 'fallback'
  /** success only: `ParsedVersions` as JSON text. */
  dataJson?: string | null
  revalidated: boolean
  /** Compressed body bytes of a 200. */
  bytes: number
  latencyMs: number
  status: number
  retryAfter?: string | null
  /** transient / fallback only: tls | connect | timeout | io | decode | internal */
  errorClass?: string | null
  error?: string | null
}

export interface NativeFetchRequest {
  url: string
  authorization?: string
  /** ETag cache entry to revalidate against and write; null skips the cache. */
  cacheFile: string | null
  /** Ask for the full document, which has the publish times. */
  fullMetadata?: boolean
  /** Overrides the 30 s headers timeout (tests). */
  headersTimeoutMs?: number
}

export interface NativeTailRequest {
  url: string
  authorization?: string
  /** How many bytes of the end of the full document to ask for. */
  bytes: number
  /** Overrides the 30 s headers timeout (tests). */
  headersTimeoutMs?: number
}

/** A range request, as `fetchTail` reports it. */
export type NativeTailOutcome = Omit<NativeFetchOutcome, 'kind' | 'dataJson'> & {
  kind: 'end' | 'refused' | 'retryable' | 'congested' | 'transient' | 'cancelled' | 'fallback'
  /** end only: the end of the document, uncompressed. */
  text?: string | null
  etag?: string | null
}

export interface NativeTransport {
  fetch(request: NativeFetchRequest, signal?: AbortSignal): Promise<NativeFetchOutcome>
  /** The end of a full document; absent from a core that sends no range requests. */
  fetchTail?(request: NativeTailRequest, signal?: AbortSignal): Promise<NativeTailOutcome>
  /** Body bytes received since the last call, for the concurrency controller. */
  takeReceivedBytes(): number
}

interface NativeModule {
  abiVersion(): number
  /** Absent fields map to Rust `None`; napi rejects explicit nulls. */
  fetchPackument?(request: {
    url: string
    requestId: number
    authorization?: string
    cacheFile?: string
    fullMetadata?: boolean
    headersTimeoutMs?: number
  }): Promise<NativeFetchOutcome>
  fetchTail?(request: {
    url: string
    requestId: number
    bytes: number
    authorization?: string
    headersTimeoutMs?: number
  }): Promise<NativeTailOutcome>
  cancelFetch?(requestId: number): void
  takeReceivedBytes?(): number
  /**
   * Runs on the libuv thread pool; writes the cache entry when given a file. Resolves to
   * `ParsedVersions` as JSON text.
   */
  decodePackument(
    raw: Buffer,
    encoding: string,
    cacheFile: string | null,
    etag: string | null
  ): Promise<string>
}

const ABIS: Partial<Record<NodeJS.Platform, Partial<Record<string, string>>>> = {
  darwin: { arm64: 'darwin-arm64', x64: 'darwin-x64' },
  win32: { arm64: 'win32-arm64-msvc', x64: 'win32-x64-msvc' },
  linux: { arm64: 'linux-arm64', x64: 'linux-x64' },
}

/**
 * The napi-rs platform suffix of the prebuilt addon for a host (the package is
 * `nativePackageName(abi)`), or null when none is published for it.
 */
export function nativeAbi({ platform, arch, isMusl }: HostInfo): string | null {
  const abi = ABIS[platform]?.[arch]
  if (!abi) return null
  return platform === 'linux' ? `${abi}-${isMusl ? 'musl' : 'gnu'}` : abi
}

/** Diagnostic report of the running process, for Linux libc detection. */
function processReport(): unknown {
  // excludeNetwork skips the report's network section, which can do slow
  // reverse DNS lookups (Node >= 22.13; not yet in the bundled @types/node).
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork?: boolean }
  report.excludeNetwork = true
  return report.getReport()
}

export function detectHost({
  platform = process.platform,
  arch = process.arch,
  getReport = processReport,
  bun = process.versions.bun,
}: {
  platform?: NodeJS.Platform
  arch?: string
  getReport?: () => unknown
  bun?: string
} = {}): HostInfo {
  let isMusl = false
  if (platform === 'linux') {
    const report = getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
    isMusl = !report?.header?.glibcVersionRuntime
  }
  return { platform, arch, isMusl, bun }
}

/**
 * The nearest directory at or above `dir` that holds a package.json: inup's own
 * root, whether this module runs from src/, from tsc's output in dist/, or
 * bundled into the CLI (dist/cli.bundle.js). `dir` itself when there is none.
 */
export function packageRoot(dir: string, exists: (path: string) => boolean = existsSync): string {
  for (let current = dir; ; current = dirname(current)) {
    if (exists(join(current, 'package.json'))) return current
    if (dirname(current) === current) return dir
  }
}

const nodeRequire = createRequire(__filename)

/**
 * The addon of the platform package installed with inup, or null without one.
 * Looked up from inup's own folder: the scanned project has no say in it.
 */
export function installedAddon(abi: string, inupRoot = packageRoot(__dirname)): string | null {
  try {
    return createRequire(join(inupRoot, 'package.json')).resolve(
      `${nativePackageName(abi)}/inup.${abi}.node`
    )
  } catch {
    return null
  }
}

interface Environment {
  host: () => HostInfo
  load: (id: string) => unknown
  installed: (abi: string) => string | null
  cacheRoot: () => string
  version: string
  download: typeof downloadNativeCore
  /** sha512 of each platform's released addon, by ABI suffix. */
  pins: Readonly<Partial<Record<string, string>>>
}

const defaultEnvironment = (): Environment => ({
  host: () => detectHost(),
  load: nodeRequire,
  installed: (abi) => installedAddon(abi),
  cacheRoot: () => envPaths(PACKAGE_NAME).cache,
  version: PACKAGE_VERSION,
  download: downloadNativeCore,
  pins: NATIVE_INTEGRITY,
})

interface Resolved {
  core: CoreName
  decoder: PackumentDecoder | null
  transport: NativeTransport | null
}

const JS_ONLY: Resolved = { core: 'js', decoder: null, transport: null }

let environment = defaultEnvironment()
let enabled = false
let downloadAllowed = true
let resolved: Resolved | null = null
let download: Promise<void> | null = null

/**
 * Turn the native core on (or off) for this process. `download: false` keeps a
 * run on TypeScript instead of fetching an addon that is neither installed nor
 * cached.
 */
export function configureNativeCore(options: { enabled: boolean; download?: boolean }): void {
  enabled = options.enabled
  downloadAllowed = options.download ?? true
  resolved = null
}

/** Test hook: override host, loading, installed addon, cache location, version, download and pins. */
export function setRustCoreEnvironment(
  env:
    | (Partial<Omit<Environment, 'host' | 'cacheRoot'>> & {
        host?: HostInfo
        cacheRoot?: string
      })
    | null
): void {
  const defaults = defaultEnvironment()
  const host = env?.host
  const cacheRoot = env?.cacheRoot
  environment = {
    host: host ? () => host : defaults.host,
    load: env?.load ?? defaults.load,
    installed: env?.installed ?? defaults.installed,
    cacheRoot: cacheRoot ? () => cacheRoot : defaults.cacheRoot,
    version: env?.version ?? defaults.version,
    download: env?.download ?? defaults.download,
    pins: env?.pins ?? defaults.pins,
  }
  resolved = null
  download = null
}

/** The download started by this process, if any (settles, never rejects). */
export function nativeCoreDownload(): Promise<void> | null {
  return download
}

/** The Rust decoder, or null when this process uses the TypeScript path. */
export function packumentDecoder(): PackumentDecoder | null {
  return resolve().decoder
}

/** The native registry transport, or null when requests go through the JS transport. */
export function nativeTransport(): NativeTransport | null {
  return resolve().transport
}

/** Which implementation handles registry responses in this process. */
export function activeCore(): CoreName {
  return resolve().core
}

function resolve(): Resolved {
  if (!resolved) {
    resolved = enabled ? loadNative() : JS_ONLY
    const transport = resolved.transport ? 'native' : 'js'
    debugLog.info(
      'rust-core',
      `native core ${enabled ? 'enabled' : 'off'}; registry decoder: ${resolved.core}, transport: ${transport}`
    )
  }
  return resolved
}

function loadNative(): Resolved {
  const host = environment.host()
  if (host.bun && lt(host.bun, OLDEST_BUN)) {
    debugLog.warn('rust-core', `no native core on Bun ${host.bun}: it needs ${OLDEST_BUN}`)
    return JS_ONLY
  }
  const abi = nativeAbi(host)
  if (!abi) {
    debugLog.warn('rust-core', `no prebuilt native core for ${process.platform}/${process.arch}`)
    return JS_ONLY
  }

  const pinned = environment.pins[abi]
  const cached = nativeCoreFile(environment.cacheRoot(), environment.version, abi)
  const installed = environment.installed(abi)
  const failures: string[] = []
  const devBuild = join(packageRoot(__dirname), 'native', 'out', `inup.${abi}.node`)
  for (const id of installed ? [devBuild, installed, cached] : [devBuild, cached]) {
    try {
      // A local build is trusted as it is; any other addon only while it is
      // byte for byte the one released with this inup, checked on every load.
      if (id === installed) verifyInstalled(installed, pinned)
      else if (id === cached) verifyCached(cached, pinned)
      const mod = environment.load(id) as Partial<NativeModule> | null
      if (typeof mod?.abiVersion !== 'function' || mod.abiVersion() !== CORE_ABI_VERSION) {
        failures.push(`${id}: incompatible addon (expected ABI ${CORE_ABI_VERSION})`)
      } else if (typeof mod.decodePackument !== 'function') {
        failures.push(`${id}: missing decodePackument`)
      } else {
        const native = mod as NativeModule
        debugLog.info('rust-core', `native core loaded from ${id}`)
        return {
          core: 'native',
          decoder: nativeDecoder(native),
          transport: transportOf(native),
        }
      }
    } catch (error) {
      failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  debugLog.info('rust-core', `native core not available yet for ${abi}`, failures)
  if (!pinned) debugLog.info('rust-core', `this inup build pins no native core for ${abi}`)
  else if (downloadAllowed) startDownload(abi, pinned)
  else debugLog.info('rust-core', 'native core download skipped for this run')
  return JS_ONLY
}

/** Throws unless the addon in `file` is the one pinned for this release. */
function verifyPinned(file: string, pinned: string | undefined): void {
  if (!pinned) throw new Error('not loaded: this inup build pins no native core for it')
  if (sha512Integrity(readFileSync(file)) !== pinned) throw new PinMismatch()
}

class PinMismatch extends Error {
  constructor() {
    super('does not match the native core released with this inup')
  }
}

/** The file belongs to the package manager: one that does not match stays, and is reported. */
function verifyInstalled(file: string, pinned: string | undefined): void {
  try {
    verifyPinned(file, pinned)
  } catch (error) {
    if (error instanceof PinMismatch) debugLog.warn('rust-core', `${file}: ${error.message}`)
    throw error
  }
}

/** A cached file that does not match is deleted, so the next download replaces it. */
function verifyCached(file: string, pinned: string | undefined): void {
  try {
    verifyPinned(file, pinned)
  } catch (error) {
    if (!(error instanceof PinMismatch)) throw error
    rmSync(file, { force: true })
    throw new Error(`${error.message}; deleted`)
  }
}

/** Fetch the addon in the background; this run stays on TypeScript. */
function startDownload(abi: string, integrity: string): void {
  if (download) return
  const { cacheRoot, version } = environment
  download = environment
    .download({ cacheRoot: cacheRoot(), version, abi, integrity })
    .then((file) => {
      debugLog.info('rust-core', `native core downloaded to ${file}; used from the next run`)
    })
    .catch((error: unknown) => {
      debugLog.warn('rust-core', `native core download failed, staying on TypeScript`, error)
    })
}

let nextRequestId = 1

/** Request ids stay in 1..2^32-2: the addon stores them as u32. */
export function followingRequestId(id: number): number {
  return id >= 0xffff_fffe ? 1 : id + 1
}

/** The transport, when the addon exports all of it (decode-only builds do not). */
function transportOf(mod: NativeModule): NativeTransport | null {
  const { fetchPackument, fetchTail, cancelFetch, takeReceivedBytes } = mod
  if (
    typeof fetchPackument !== 'function' ||
    typeof cancelFetch !== 'function' ||
    typeof takeReceivedBytes !== 'function'
  ) {
    return null
  }
  /** Starts a request under a fresh id, which the signal cancels it by. */
  const send = async <T>(start: (requestId: number) => Promise<T>, signal?: AbortSignal) => {
    const requestId = nextRequestId
    nextRequestId = followingRequestId(nextRequestId)
    const pending = start(requestId)
    if (!signal) return pending
    const cancel = () => cancelFetch.call(mod, requestId)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    try {
      return await pending
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  return {
    takeReceivedBytes: () => takeReceivedBytes.call(mod),
    // napi maps absent object fields to Rust `None`, but rejects explicit
    // nulls: send only the fields that have a value.
    fetch: ({ url, authorization, cacheFile, fullMetadata, headersTimeoutMs }, signal) =>
      send(
        (requestId) =>
          fetchPackument.call(mod, {
            url,
            requestId,
            ...(authorization ? { authorization } : {}),
            ...(cacheFile ? { cacheFile } : {}),
            ...(fullMetadata ? { fullMetadata } : {}),
            ...(headersTimeoutMs ? { headersTimeoutMs } : {}),
          }),
        signal
      ),
    ...(typeof fetchTail === 'function' && {
      fetchTail: ({ url, authorization, bytes, headersTimeoutMs }, signal) =>
        send(
          (requestId) =>
            fetchTail.call(mod, {
              url,
              requestId,
              bytes,
              ...(authorization ? { authorization } : {}),
              ...(headersTimeoutMs ? { headersTimeoutMs } : {}),
            }),
          signal
        ),
    }),
  }
}

function nativeDecoder(mod: NativeModule): PackumentDecoder {
  return async ({ raw, encoding, cache }) =>
    toParsedVersions(
      JSON.parse(
        await mod.decodePackument(raw, encoding, cache?.file ?? null, cache?.etag ?? null)
      ) as RawParsed
    )
}

/** Same keys, in the same order, as parseVersions returns. */
export function toParsedVersions(parsed: RawParsed): ParsedVersions {
  return {
    latestVersion: parsed.latestVersion,
    allVersions: parsed.allVersions,
    prereleaseVersions: parsed.prereleaseVersions,
    latestTag: parsed.latestTag ?? undefined,
    deprecations: parsed.deprecations ?? undefined,
    engines: parsed.engines ?? undefined,
    modified: parsed.modified ?? undefined,
    publishTimes: parsed.publishTimes ?? undefined,
  }
}
