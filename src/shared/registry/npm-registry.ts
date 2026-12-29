import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { brotliDecompress, gunzip, inflate } from 'node:zlib'

const gunzipAsync = promisify(gunzip)
const inflateAsync = promisify(inflate)
const brotliDecompressAsync = promisify(brotliDecompress)

import { NPM_REGISTRY_URL, POOL_CONNECTIONS } from '../config'
import { debugLog } from '../debug-logger'
import { etagFileFor, readEtag, writeEtag } from '../http/etag-store'
import { type ControlTick, HillClimbController } from '../http/hill-climb-controller'
import { InflightMap } from '../http/inflight'
import { httpRequestFollowing } from '../http/redirect'
import { ResizableSemaphore } from '../http/resizable-semaphore'
import { isCongestionStatus, isRetryableStatus, parseRetryAfterMs, sleep } from '../http/retry'
import { clamp } from '../math'
import { insertInListOrder } from '../package-names'
import { stripControlCharacters } from '../terminal/text'
import type { FetchPackageVersionsOptions, OnPackageReadyCallback } from '../types'
import { type ParsedVersions, parseVersions } from '../versions'
import { decodeOffThread } from './decode-pool'
import { type RegistryTarget, registryTargetFor } from './registry-config'
import {
  type NativeTransport,
  nativeTransport,
  type PackumentDecodeRequest,
  packumentDecoder,
  type RawParsed,
  toParsedVersions,
} from './rust-core'

// Aliased so the registry payload can never drift from what parseVersions emits.
export type PackageVersionData = ParsedVersions & {
  /** Set on an answer without `publishTimes` that a release-age cooldown can do without. */
  publishTimesNotNeeded?: true
}

/** A release-age cooldown, as far as it decides what to ask a registry for. */
export interface ReleaseAgePolicy {
  /** How long a version has to be out, above 0. */
  minutes: number
  /** Whether every version of the package is exempt. */
  isExempt: (packageName: string) => boolean
}

const inFlightLookups = new InflightMap<PackageVersionData>()

// Time allowed until a registry response's headers arrive, then between the chunks
// of its body. A stalled connection would otherwise stay invisible to the
// completion-based adaptive controller, and keep the run waiting forever; with the
// timeout it surfaces as a transient error the controller reacts to and the retry
// loop handles. A body that keeps coming has no time limit.
const SILENCE_TIMEOUT_MS = 30_000

const MAX_REGISTRY_ATTEMPTS = 3
const RETRY_BACKOFF_MS = [500, 1500, 3000]
// The longest Retry-After worth waiting for. A registry that asks for more gets no second
// request: it would refuse that too, and somebody is waiting for this run.
const MAX_RETRY_AFTER_MS = 120_000

async function getFreshPackageData(
  packageName: string,
  currentVersion: string | undefined,
  fullMetadata: boolean,
  onAttempt?: AttemptObserver,
  onChunk?: OnChunk,
  signal?: AbortSignal
): Promise<PackageVersionData> {
  // A cancellable run owns its request; cancelling it must not abort another
  // caller's deduplicated lookup of the same package.
  if (signal) return fetchPackageFromRegistry(packageName, fullMetadata, onAttempt, onChunk, signal)
  // Abbreviated and full responses parse to different shapes, so they must never
  // share an in-flight entry.
  const cacheKey = `${packageName}@${currentVersion ?? ''}${fullMetadata ? '#full' : ''}`
  return inFlightLookups.dedupe(cacheKey, () =>
    fetchPackageFromRegistry(packageName, fullMetadata, onAttempt, onChunk)
  )
}

// Where `modified` is known to be no older than any version. Another registry, a mirror or a proxy
// may keep an older one there, and a cooldown that trusted it would let a new version through.
const PUBLIC_REGISTRIES = new Set([NPM_REGISTRY_URL, 'https://registry.yarnpkg.com'])

// With a longer window so many packages changed within it that asking for the abbreviated document
// first costs more than it saves.
const MAX_WINDOW_TO_ASK_FIRST = 7 * 24 * 60
// And so does a project of packages that release all the time, whatever the window: once more than
// half of at least this many needed both documents, the rest of the run asks for the full one right
// away.
const ENOUGH_TO_JUDGE = 8

/** What a run with a release-age cooldown knows about its packages as a whole. */
interface CooldownRun {
  /** How many names of each scope it looks up. Names without one are not counted. */
  scopes: Map<string | undefined, number>
  /** The packages it asked for the abbreviated document first. */
  askedFirst: number
  /** Those that needed the full document as well. */
  needingBoth: number
}

const scopeOf = (packageName: string): string | undefined =>
  packageName.startsWith('@') ? packageName.slice(0, packageName.indexOf('/')) : undefined

/**
 * Whether others of the package's scope are looked up too. Those are mostly released together, so
 * one that needs the full document means that all do, and they are asked before any has answered.
 * `@types` is many authors' packages, each released when it changes.
 */
function isOneOfAFamily({ scopes }: CooldownRun, packageName: string): boolean {
  const scope = scopeOf(packageName)
  return scope !== '@types' && (scopes.get(scope) ?? 0) > 1
}

/**
 * What a run with a release-age cooldown needs of a package. Only the full document has the publish
 * times, several times the size of the abbreviated one. That one says when the package last changed,
 * and a package that didn't within the window has no version the cooldown could hold back.
 */
async function getPackageDataForReleaseAge(
  packageName: string,
  currentVersion: string | undefined,
  { minutes, isExempt }: ReleaseAgePolicy,
  run: CooldownRun,
  onAttempt?: AttemptObserver,
  onChunk?: OnChunk,
  signal?: AbortSignal
): Promise<PackageVersionData> {
  const get = (fullMetadata: boolean) =>
    getFreshPackageData(packageName, currentVersion, fullMetadata, onAttempt, onChunk, signal)
  const cutoff = Date.now() - minutes * 60_000
  const target = registryTargetFor(packageName)
  if (
    !target ||
    !PUBLIC_REGISTRIES.has(`${target.origin}${target.pathPrefix}`) ||
    minutes > MAX_WINDOW_TO_ASK_FIRST
  ) {
    return get(true)
  }
  const exempt = isExempt(packageName)
  if (
    !exempt &&
    ((run.askedFirst >= ENOUGH_TO_JUDGE && run.needingBoth * 2 > run.askedFirst) ||
      isOneOfAFamily(run, packageName) ||
      hasFullDocument(target, packageName))
  ) {
    return get(true)
  }
  const data = await get(false)
  if (data.latestVersion === 'unknown') return data
  const cleared = { ...data, publishTimesNotNeeded: true as const }
  if (exempt) return cleared
  run.askedFirst++
  if (Date.parse(data.modified ?? '') <= cutoff) return cleared
  run.needingBoth++
  signal?.throwIfAborted()
  return get(true)
}

/**
 * Whether the full document is in the cache: a run before this one needed it. Asked for with its
 * ETag it costs one request at most, and nothing to download while the package did not change.
 */
function hasFullDocument(target: RegistryTarget, packageName: string): boolean {
  const path = encodeRegistryPath(packageName, target.pathPrefix)
  return readEtag(cacheKeyOf(target.origin, path, true)) !== null
}

// Full-packument responses parse to richer data (publish times), so they get their own cache entry:
// a 304 must never revive an abbreviated-format body. Origin-qualified, so two registries can never
// collide on a path.
const cacheKeyOf = (origin: string, path: string, fullMetadata: boolean) =>
  `${origin}${path}${fullMetadata ? '#full' : ''}`

const encodeRegistryPath = (packageName: string, pathPrefix: string): string => {
  const encodedName = packageName.startsWith('@')
    ? `@${encodeURIComponent(packageName.slice(1).split('/')[0])}/${encodeURIComponent(
        packageName.slice(packageName.indexOf('/') + 1)
      )}`
    : encodeURIComponent(packageName)
  return `${pathPrefix}/${encodedName}`
}

type RegistryAttemptOutcome =
  | {
      kind: 'success'
      data: PackageVersionData
      latencyMs: number
      revalidated: boolean
      /** Compressed body bytes received (0 for a 304). */
      bytes: number
    }
  | { kind: 'not-found' }
  /** 401/403: the registry refused the request. Final like not-found, but reported. */
  | { kind: 'denied'; origin: string; status: number }
  | { kind: 'retryable' }
  | { kind: 'congested'; retryAfterMs: number | null }
  | { kind: 'transient' }

/**
 * Observes the outcome of each single attempt so the adaptive controller can see
 * congestion, errors, and success latency. Latency is reported ONLY for
 * successful single attempts — never including retry backoff — so the EWMA stays
 * a clean signal of true round-trip time.
 */
export type AttemptObserver = (outcome: RegistryAttemptOutcome) => void

/** Called with each body chunk's byte length as it arrives. */
type OnChunk = (bytes: number) => void

/** A package lookup the registry refused (401/403). */
export interface RegistryAccessDenial {
  packageName: string
  /**
   * Registry origin only: never a path, credentials or the auth header. Where a variable gave it,
   * words for the setting that names it.
   */
  origin: string
  status: number
}

/**
 * A final non-2xx answer. 401/403 mean the registry refused the credentials (or
 * their absence), which is not the same as the package not existing: an expired
 * token must not pass for a missing package.
 */
const finalFailure = (origin: string, status: number): RegistryAttemptOutcome =>
  status === 401 || status === 403 ? { kind: 'denied', origin, status } : { kind: 'not-found' }

/**
 * Read a response body to a Buffer chunk by chunk, so the caller can account
 * bytes as they arrive (the adaptive controller measures cold windows in
 * bytes/sec).
 */
async function readBody(body: AsyncIterable<Uint8Array>, onChunk?: OnChunk): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of body) {
    onChunk?.(chunk.length)
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.concat(chunks)
}

/** Decompress a response body according to its content-encoding. */
async function decompressBody(raw: Buffer, encoding: string | undefined): Promise<Buffer> {
  if (encoding === 'gzip') return gunzipAsync(raw)
  if (encoding === 'br') return brotliDecompressAsync(raw)
  if (encoding === 'deflate') return inflateAsync(raw)
  return raw
}

/**
 * Turn a 200 body into version data and persist its ETag entry for the next
 * run's conditional request. Uses the Rust core when one is loaded; if it
 * fails, the TypeScript path handles the body.
 *
 * The Rust decoder reads only the fields of the abbreviated document and drops
 * `time`, so a full-packument body is always decoded in TypeScript — otherwise
 * the publish times the release-age policy needs would vanish silently.
 */
async function decodePackument(
  raw: Buffer,
  encoding: string | undefined,
  cacheKey: string,
  etag: string | undefined,
  fullMetadata: boolean
): Promise<PackageVersionData> {
  const rustDecode = fullMetadata ? null : packumentDecoder()
  if (rustDecode) {
    let cache: PackumentDecodeRequest['cache'] = null
    if (etag) {
      const file = etagFileFor(cacheKey)
      if (file) cache = { file, etag }
    }
    try {
      return await rustDecode({ raw, encoding: encoding ?? '', cache })
    } catch (error) {
      debugLog.warn('npm-registry', 'Rust decoder failed, falling back to TypeScript', error)
    }
  }
  const data = await decodeInTypeScript(raw, encoding)
  if (etag) {
    writeEtag(cacheKey, etag, data)
  }
  return data
}

/** A big body goes to a decode worker; a small one, or one the pool turned down, stays here. */
async function decodeInTypeScript(
  raw: Buffer,
  encoding: string | undefined
): Promise<PackageVersionData> {
  const offThread = decodeOffThread(raw, encoding ?? '')
  if (offThread) {
    try {
      return await offThread
    } catch {
      // The worker failed before answering; the body is still here to decode.
    }
  }
  return parseVersions((await decompressBody(raw, encoding)).toString('utf8'))
}

// Origins where the native transport failed in a way Node's own stack might not
// (TLS trust, an internal error): the rest of this run uses the JS transport.
const jsOnlyOrigins = new Set<string>()

/** The native transport for an origin, or null to use the JS transport. */
function nativeTransportFor(origin: string): NativeTransport | null {
  if (jsOnlyOrigins.has(origin)) return null
  return nativeTransport()
}

/**
 * One registry attempt through the native transport. Resolves to null when the
 * attempt should be redone with the JS transport (the origin is then pinned to it).
 */
async function attemptNative(
  transport: NativeTransport,
  target: RegistryTarget,
  path: string,
  signal?: AbortSignal
): Promise<RegistryAttemptOutcome | null> {
  const result = await transport.fetch(
    {
      url: `${target.origin}${path}`,
      authorization: target.authHeader,
      cacheFile: etagFileFor(`${target.origin}${path}`),
    },
    signal
  )
  const latencyMs = Math.round(result.latencyMs)
  const called = target.shown ?? target.origin
  switch (result.kind) {
    case 'success':
      // A success always carries data; the guard only satisfies the types.
      /* v8 ignore next */
      if (!result.dataJson) return { kind: 'transient' }
      return {
        kind: 'success',
        data: toParsedVersions(JSON.parse(result.dataJson) as RawParsed),
        latencyMs,
        revalidated: result.revalidated,
        bytes: result.bytes,
      }
    case 'not-found':
      return finalFailure(called, result.status)
    case 'retryable':
      return { kind: 'retryable' }
    case 'congested':
      return { kind: 'congested', retryAfterMs: parseRetryAfterMs(result.retryAfter ?? undefined) }
    case 'transient':
      return { kind: 'transient' }
    case 'cancelled':
      signal?.throwIfAborted()
      return { kind: 'transient' }
    default:
      jsOnlyOrigins.add(target.origin)
      debugLog.warn(
        'npm-registry',
        `native transport unavailable for ${called} (${result.errorClass}), using the JS transport`,
        // The error quotes the address.
        target.shown === undefined ? result.error : undefined
      )
      return null
  }
}

async function attemptRegistryFetch(
  target: RegistryTarget,
  path: string,
  fullMetadata: boolean,
  onChunk?: OnChunk,
  signal?: AbortSignal
): Promise<RegistryAttemptOutcome> {
  // The native transport asks for — and its decoder keeps — only the abbreviated
  // document, which carries no `time`. A run that needs publish times takes the
  // JS path instead of silently losing the field the policy depends on.
  const transport = fullMetadata ? null : nativeTransportFor(target.origin)
  if (transport) {
    const outcome = await attemptNative(transport, target, path, signal)
    if (outcome) return outcome
  }
  return attemptWithNodeHttp(target, path, fullMetadata, onChunk, signal)
}

async function attemptWithNodeHttp(
  target: RegistryTarget,
  path: string,
  fullMetadata: boolean,
  onChunk?: OnChunk,
  signal?: AbortSignal
): Promise<RegistryAttemptOutcome> {
  const startedAt = Date.now()
  // Conditional request: if we have a stored ETag for this packument, ask the
  // registry to validate it. Unchanged → 304 (no body) and we reuse stored data.
  // This still hits the registry every run, so data is never served stale.
  const cacheKey = cacheKeyOf(target.origin, path, fullMetadata)
  const cached = readEtag(cacheKey)
  try {
    const requestHeaders: Record<string, string> = {
      // The abbreviated install-v1 format is much smaller but has no `time` field;
      // release-age policies need publish times, hence the full packument.
      accept: fullMetadata ? 'application/json' : 'application/vnd.npm.install-v1+json',
      'accept-encoding': 'gzip, deflate, br',
    }
    if (target.authHeader) {
      requestHeaders.authorization = target.authHeader
    }
    if (cached) {
      requestHeaders['if-none-match'] = cached.etag
    }

    const { statusCode, headers, body } = await httpRequestFollowing(target.origin, {
      path,
      headers: requestHeaders,
      silenceTimeoutMs: SILENCE_TIMEOUT_MS,
      signal,
    })

    // Registry confirmed our cached copy is current — reuse it, skip the download.
    if (statusCode === 304 && cached) {
      await body.dump().catch(() => undefined)
      return {
        kind: 'success',
        data: cached.data,
        latencyMs: Date.now() - startedAt,
        revalidated: true,
        bytes: 0,
      }
    }

    if (statusCode < 200 || statusCode >= 300) {
      await body.dump().catch(() => undefined)
      if (isCongestionStatus(statusCode)) {
        return {
          kind: 'congested',
          retryAfterMs: parseRetryAfterMs(headers['retry-after']),
        }
      }
      if (isRetryableStatus(statusCode)) {
        return { kind: 'retryable' }
      }
      return finalFailure(target.shown ?? target.origin, statusCode)
    }

    const raw = await readBody(body, onChunk)
    const encodingHeader = headers['content-encoding']
    const encoding = (Array.isArray(encodingHeader) ? encodingHeader[0] : encodingHeader)
      ?.toString()
      .toLowerCase()
    const etagHeader = headers.etag
    const etag = (Array.isArray(etagHeader) ? etagHeader[0] : etagHeader)?.toString()
    const data = await decodePackument(raw, encoding, cacheKey, etag, fullMetadata)

    return {
      kind: 'success',
      data,
      latencyMs: Date.now() - startedAt,
      revalidated: false,
      bytes: raw.length,
    }
  } catch {
    signal?.throwIfAborted()
    // Every network failure is treated as transient, known or not, so we try
    // the fallback rather than silently returning 'unknown'.
    return { kind: 'transient' }
  }
}

async function fetchFromRegistryWithRetries(
  target: RegistryTarget,
  path: string,
  fullMetadata: boolean,
  onAttempt?: AttemptObserver,
  onChunk?: OnChunk,
  signal?: AbortSignal
): Promise<RegistryAttemptOutcome> {
  let lastOutcome: RegistryAttemptOutcome = { kind: 'transient' }
  for (let attempt = 0; attempt < MAX_REGISTRY_ATTEMPTS; attempt++) {
    signal?.throwIfAborted()
    const outcome = await attemptRegistryFetch(target, path, fullMetadata, onChunk, signal)
    onAttempt?.(outcome)
    if (outcome.kind === 'success' || outcome.kind === 'not-found' || outcome.kind === 'denied') {
      return outcome
    }
    lastOutcome = outcome
    if (attempt < MAX_REGISTRY_ATTEMPTS - 1) {
      // Honor Retry-After on congestion; otherwise exponential backoff. These
      // sleeps are deliberately NOT timed into the controller's latency EWMA.
      const congestedWait =
        outcome.kind === 'congested' && outcome.retryAfterMs !== null ? outcome.retryAfterMs : null
      if (congestedWait !== null && congestedWait > MAX_RETRY_AFTER_MS) break
      const backoff =
        congestedWait ?? RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)]
      if (signal) await delay(backoff, undefined, { signal })
      else await sleep(backoff)
    }
  }
  return lastOutcome
}

async function fetchPackageFromRegistry(
  packageName: string,
  fullMetadata: boolean,
  onAttempt?: AttemptObserver,
  onChunk?: OnChunk,
  signal?: AbortSignal
): Promise<PackageVersionData> {
  // Scoped packages may live on a different registry (with credentials) than
  // unscoped ones — resolved from the npm config chain, memoized per scope.
  const target = registryTargetFor(packageName)
  // Nobody knows where this package lives, so nobody is asked. npmConfigIssues() says why.
  if (!target) return { latestVersion: 'unknown', allVersions: [] }
  const path = encodeRegistryPath(packageName, target.pathPrefix)
  const outcome = await fetchFromRegistryWithRetries(
    target,
    path,
    fullMetadata,
    onAttempt,
    onChunk,
    signal
  )

  if (outcome.kind === 'success') {
    return withoutControlCharacters(outcome.data)
  }

  // Not found, refused, or exhausted retries against real errors: report unavailable.
  // The registry is the single source of truth — there is no secondary fetch.
  return { latestVersion: 'unknown', allVersions: [] }
}

/**
 * Deprecation messages and engines ranges are free text from the package
 * author, and both reach the terminal. Cleaned here because every source meets
 * here: either decoder, and a 304 served from an ETag entry written by either
 * (or by an older release).
 */
function withoutControlCharacters(data: PackageVersionData): PackageVersionData {
  for (const note of [...(data.deprecations ?? []), ...(data.engines ?? [])]) {
    note.text = stripControlCharacters(note.text)
  }
  return data
}

export type PackageVersionFetchOptions = {
  onPackageReady?: OnPackageReadyCallback
  currentVersions?: Map<string, string>
  onControlTick?: (tick: ControlTick) => void
  /** Per-package successful round-trip latency, for perf diagnostics. */
  onPackageTiming?: (name: string, latencyMs: number) => void
  /** Fires once per package whose registry refused access (401/403). */
  onAccessDenied?: (denial: RegistryAccessDenial) => void
  /**
   * The release-age cooldown of the run. Packages that it could hold something back of come with
   * their publish times, which only the FULL packument has.
   */
  releaseAge?: ReleaseAgePolicy
} & FetchPackageVersionsOptions

/** A registry fetch whose package list can still grow while it runs. */
export interface PackageVersionFetch {
  /** Queue more packages: each name once per run, and never after `finish()`. */
  add(packageNames: Iterable<string>): void
  /** The list is complete. Resolves with every package's data once all of them have resolved. */
  finish(): Promise<Map<string, PackageVersionData>>
}

/**
 * Fetches version data for a list of packages from the npm registry.
 *
 * Concurrency model:
 * - A single resizable semaphore caps in-flight fetches. Package names are
 *   pulled from a work queue and dispatched as slots free up (a lazy pump),
 *   rather than pre-sliced into fixed batches. The queue is kept in list order
 *   (scoped first, then by name), so results arrive roughly in the order the
 *   picker shows them.
 * - A hill-climb controller moves the limit at run time: it slow-starts and
 *   climbs to the goodput knee — adapting DOWN on slow-but-healthy links — and
 *   backs off on congestion (429/503) or errors. `concurrency` pins the limit
 *   outright and disables the controller.
 * - Tiny runs skip the controller and run at a fixed `min(learned ?? ceil, count)`
 *   so they never crawl up from the floor and lose to fixed — while still
 *   honoring a persisted slow-link profile.
 * - No body timeout: slow responses finish. Real network errors and header
 *   stalls are retried with backoff; after the retry budget is exhausted the
 *   package is reported unavailable (`latestVersion: 'unknown'`).
 * - Unchanged packuments are revalidated via ETag (304), skipping re-download.
 *
 * Callbacks:
 * - `onPackageReady` fires once per package the moment it resolves, in
 *   completion order. Consumers that need a stable order sort on their side;
 *   nothing waits for a slower earlier package.
 * - `onControlTick` (optional) reports each adaptive control decision for
 *   instrumentation.
 * - `onNetworkProfile` (optional) fires once at the end of a run whose
 *   hill-climb controller settled on a limit worth persisting.
 * - `onAccessDenied` (optional) fires for each package whose registry refused
 *   the request (401/403). Refusals are not retried; the package reports
 *   unavailable like a 404.
 */
export async function fetchPackageVersions(
  packageNames: string[],
  options: PackageVersionFetchOptions = {}
): Promise<Map<string, PackageVersionData>> {
  const lookups = startPackageVersionFetch(options)
  lookups.add(packageNames)
  return lookups.finish()
}

/**
 * `fetchPackageVersions` for a list that is still being discovered: requests go
 * out while the caller keeps adding packages, so a repository scan and its
 * registry lookups overlap.
 *
 * Sizing a run takes its total: whether the controller runs at all, the fixed
 * limit of a small run, where the run tail starts. Requests therefore wait
 * until the list is complete or has reached the size the controller takes over
 * at — from there on no package added later can change how the run is sized.
 * Until the list is complete the run tail is never declared, and a window in
 * which a slot sat idle for lack of work is not judged: it measured the caller,
 * not the link.
 */
export function startPackageVersionFetch(
  options: PackageVersionFetchOptions = {}
): PackageVersionFetch {
  const packageData = new Map<string, PackageVersionData>()
  const cooldown: CooldownRun = { scopes: new Map(), askedFirst: 0, needingBoth: 0 }
  // Names added before the requests start.
  const backlog: string[] = []
  const workers: Promise<void>[] = []
  let total = 0
  let completedCount = 0
  // Set by finish(): `total` is final from then on.
  let complete = false

  const pinned = options.concurrency
  const networkProfile = options.networkProfile ?? null

  const start = () => {
    const controller =
      pinned === undefined && HillClimbController.shouldControl(total)
        ? new HillClimbController(total, {
            profile: networkProfile,
            onTick: options.onControlTick,
          })
        : null
    const initialLimit =
      pinned !== undefined
        ? // Belt-and-braces: the flag and config file validators already bound the pin, but
          // this is the last stop before the semaphore — never exceed the pool.
          clamp(Math.floor(pinned), 1, Math.min(total, POOL_CONNECTIONS))
        : controller
          ? controller.getLimit()
          : // Too small to control: smart fixed start, capped by any learned
            // slow-link limit so small projects still benefit from the profile.
            Math.max(1, Math.min(networkProfile?.learnedLimit ?? POOL_CONNECTIONS, total))
    const semaphore = new ResizableSemaphore(initialLimit)

    // Streamed body bytes feed the controller's cold-window goodput as they
    // arrive, not when a response completes — completion order is size-biased.
    const onChunk: OnChunk | undefined = controller
      ? (bytes) => controller.recordBytes(bytes)
      : undefined

    // --- per-attempt observer ---------------------------------------------------
    // Feeds the adaptive controller AND (optionally) reports per-package latency
    // and refusals. Built per package so the callbacks know the name.
    const observerFor = (packageName: string): AttemptObserver | undefined => {
      if (!controller && !options.onPackageTiming && !options.onAccessDenied) return undefined
      return (outcome) => {
        if (outcome.kind === 'success') {
          // A success can also demand an immediate limit change (the hill-climb
          // controller's failed profile validation), so apply any returned limit.
          const next = controller?.record('success', outcome.latencyMs, {
            revalidated: outcome.revalidated,
            bytes: outcome.bytes,
          })
          if (next != null) semaphore.setLimit(next)
          options.onPackageTiming?.(packageName, outcome.latencyMs)
        } else if (outcome.kind === 'congested') {
          const next = controller?.record('congested')
          if (next != null) semaphore.setLimit(next)
        } else if (outcome.kind === 'retryable') {
          controller?.record('retryable')
        } else if (outcome.kind === 'transient') {
          controller?.record('transient')
        } else if (outcome.kind === 'denied') {
          options.onAccessDenied?.({ packageName, origin: outcome.origin, status: outcome.status })
        }
      }
    }

    // --- worker: one package, once a slot frees up --------------------------------
    // Packages waiting for a slot, in list order. Each worker takes the first one once its
    // slot frees up, so lookups go out in the order the picker lists them, whatever order the
    // scan found them in.
    const waiting: string[] = []
    const runOne = async (): Promise<void> => {
      await semaphore.acquire()
      // One worker is started per name added, so a worker always finds one waiting.
      const packageName = waiting.shift() as string
      try {
        options.signal?.throwIfAborted()
        const currentVersion = options.currentVersions?.get(packageName)
        const observer = observerFor(packageName)
        const data = options.releaseAge
          ? await getPackageDataForReleaseAge(
              packageName,
              currentVersion,
              options.releaseAge,
              cooldown,
              observer,
              onChunk,
              options.signal
            )
          : await getFreshPackageData(
              packageName,
              currentVersion,
              false,
              observer,
              onChunk,
              options.signal
            )
        options.signal?.throwIfAborted()
        packageData.set(packageName, data)
        completedCount++
        options.onPackageReady?.({ packageName, data })

        if (controller) {
          // Run tail: with fewer pending items than the limit the drain would
          // read as a goodput collapse — stop deciding (and stop learning).
          if (complete && total - completedCount < 2 * controller.getLimit()) {
            controller.freeze()
          }
          // Bytes streamed by the native transport since the last completion.
          const nativeBytes = nativeTransport()?.takeReceivedBytes() ?? 0
          if (nativeBytes > 0) onChunk?.(nativeBytes)
          const next = controller.maybeTick()
          if (next !== null) semaphore.setLimit(next)
          // Nothing queued for the slot this completion frees while the caller
          // is still adding packages: it idles, and the window must not count.
          if (!complete && semaphore.getWaiterCount() === 0) controller.noteStarved()
        }
      } finally {
        semaphore.release()
      }
    }

    // The pump: every package gets a worker right away, and each one waits on
    // the semaphore before doing work, so the semaphore — not the dispatch —
    // enforces the limit. Growing the limit lets queued acquirers through.
    // A worker can fail (cancellation) before finish() awaits it; it is marked
    // handled here and still fails the run there.
    const dispatch = (packageName: string) => {
      insertInListOrder(waiting, packageName)
      const worker = runOne()
      worker.catch(() => undefined)
      workers.push(worker)
    }
    for (const packageName of backlog.splice(0)) dispatch(packageName)
    return { controller, dispatch }
  }

  let run: ReturnType<typeof start> | null = null

  return {
    add(packageNames) {
      // Counted before any of them goes out: the first of a scope already knows of the second.
      for (const packageName of packageNames) {
        const scope = scopeOf(packageName)
        if (scope) cooldown.scopes.set(scope, (cooldown.scopes.get(scope) ?? 0) + 1)
      }
      for (const packageName of packageNames) {
        total++
        if (run) run.dispatch(packageName)
        else backlog.push(packageName)
      }
      // Big enough that nothing added later changes how the run is sized.
      if (!run && HillClimbController.shouldControl(total)) run = start()
    },

    async finish() {
      complete = true
      if (total === 0) return packageData
      // A list that stayed small starts now, sized by its final count.
      run ??= start()
      await Promise.all(workers)

      if (run.controller && options.onNetworkProfile) {
        const settled = run.controller.getSettledProfile()
        if (settled) options.onNetworkProfile(settled)
      }

      return packageData
    },
  }
}

/**
 * Clears the in-run in-flight dedupe map. Only meaningful within a single run
 * (the map collapses duplicate concurrent lookups); registry data itself is
 * never cached in memory across runs. Used by tests to isolate fetches.
 */
export function clearPackageCache(): void {
  inFlightLookups.clear()
  jsOnlyOrigins.clear()
}
