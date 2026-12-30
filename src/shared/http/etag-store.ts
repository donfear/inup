import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import envPaths from 'env-paths'
import { PACKAGE_NAME } from '../config'
import type { PackageVersionData } from '../registry/npm-registry'

/**
 * On-disk ETag store for conditional registry requests.
 *
 * Same mechanism npm's own client uses (npm-registry-fetch → make-fetch-happen →
 * cacache): persist each response's ETag alongside the parsed data, then send
 * `If-None-Match` on the next run. When the packument is unchanged the registry
 * replies `304 Not Modified` with no body (~37ms vs downloading multiple MB), and
 * we reuse the stored data.
 *
 * AGE: a file's mtime says when the entry was written, or used a week or more after that
 * (renewEtag).
 *
 * FRESHNESS: this never serves stale data. Every run still issues a request; a
 * 304 is the registry *validating* that nothing changed. We skip the re-download,
 * never the network round-trip.
 *
 * Best-effort throughout: any read/write/parse failure is swallowed and the fetch
 * falls back to a normal unconditional request. A corrupt, missing, or
 * un-writable cache can never break a run or produce incorrect results.
 */

interface EtagEntry {
  etag: string
  data: PackageVersionData
}

/** Bump when the on-disk entry shape changes; old generations are ignored. */
const SCHEMA = 'v3' // v3: PackageVersionData gained latestTag, and notes on every version

const DAY_MS = 24 * 60 * 60 * 1000

/** Entries whose file is older than this are swept on first access. */
const MAX_AGE_MS = 14 * DAY_MS

/**
 * An entry that is used gets a new time once its own is older than this, so that one used at least
 * once a week is never swept. Not on every use: that would be a write per package and run.
 */
const RENEW_AFTER_MS = 7 * DAY_MS

let enabled = true
let sweptThisProcess = false
let cacheRootOverride: string | null = null
let resolvedSchemaDir: string | null = null
/**
 * Names of the entries that are older than RENEW_AFTER_MS. The sweep looks at every entry anyway,
 * so knowing which to renew costs a run nothing more.
 */
const dueForRenewal = new Set<string>()

/** Allow tests/callers to toggle the store without touching call sites. */
export function setEtagCacheEnabled(value: boolean): void {
  enabled = value
}

/**
 * Test hook: point the store at an isolated root instead of the user's real
 * cache directory (null restores the default). Tests must never wipe or race
 * on the persistent per-user cache.
 */
export function setEtagCacheRoot(root: string | null): void {
  cacheRootOverride = root
  resolvedSchemaDir = null
  sweptThisProcess = false
  dueForRenewal.clear()
}

/** The root holding one subdirectory per schema generation. */
function cacheRoot(): string {
  // Version data is not project-specific, so it lives in the per-user cache
  // directory (env-paths, like the config dir), shared across every project the
  // user scans. It used to live in the OS temp dir, but macOS clears that on
  // reboot and Linux distros sweep it periodically — throwing the cache away
  // exactly when it is most useful.
  return cacheRootOverride ?? join(envPaths(PACKAGE_NAME).cache, 'etag-cache')
}

/** Resolve (and lazily create) the cache directory, sweeping stale entries once. */
function cacheDir(): string {
  if (resolvedSchemaDir === null) {
    // The location is process-invariant; derive it once instead of running
    // env-paths on every cache read/write of the registry hot path.
    resolvedSchemaDir = join(cacheRoot(), SCHEMA)
  }
  const dir = resolvedSchemaDir
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  if (!sweptThisProcess) {
    sweptThisProcess = true
    sweepStale(dir)
    sweepOldGenerations(cacheRoot())
  }
  return dir
}

/** Delete entries older than MAX_AGE_MS and note which to renew. Best-effort, runs once. */
function sweepStale(dir: string): void {
  try {
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      try {
        const age = now - statSync(file).mtimeMs
        if (age > MAX_AGE_MS) unlinkSync(file)
        else if (age > RENEW_AFTER_MS) dueForRenewal.add(name)
      } catch {
        /* skip files we can't stat/remove */
      }
    }
  } catch {
    /* sweeping is optional; never fail a run over it */
  }
}

/**
 * Remove schema generations other than the active one. The cache directory is
 * persistent (unlike the old tmpdir location, which the OS reclaimed), so after
 * a SCHEMA bump the previous generation would otherwise live on disk forever.
 */
function sweepOldGenerations(root: string): void {
  try {
    for (const name of readdirSync(root)) {
      if (name === SCHEMA) continue
      try {
        rmSync(join(root, name), { recursive: true, force: true })
      } catch {
        /* skip generations we can't remove */
      }
    }
  } catch {
    /* sweeping is optional; never fail a run over it */
  }
}

/** Stable, filesystem-safe filename for a cache key (the registry path). */
function nameFor(key: string): string {
  // Not `crypto.hash`, which Bun has only from 1.2.
  return `${createHash('sha1').update(key).digest('hex')}.json`
}

function fileFor(key: string): string {
  return join(cacheDir(), nameFor(key))
}

/** Read a stored entry, or null if absent/unreadable/disabled. */
export function readEtag(key: string): EtagEntry | null {
  if (!enabled) return null
  try {
    const file = fileFor(key)
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as EtagEntry
    if (!parsed || typeof parsed.etag !== 'string' || !parsed.data) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * The file an entry for `key` lives in, or null when the store is disabled or
 * the directory is unusable. Lets the optional Rust core write the entry off
 * the main thread; its content must match writeEtag's JSON.stringify({ etag, data }).
 */
export function etagFileFor(key: string): string | null {
  if (!enabled) return null
  try {
    return fileFor(key)
  } catch {
    return null
  }
}

/** Persist an entry. Best-effort; failures are ignored. */
export function writeEtag(key: string, etag: string, data: object): void {
  if (!enabled || !etag) return
  try {
    writeFileSync(fileFor(key), JSON.stringify({ etag, data }))
  } catch {
    /* best-effort */
  }
}

/**
 * The entry for `key` was used and still holds: the registry answered 304, or its publish times
 * were read. That keeps it from being swept, with at most one write a week. Best-effort.
 */
export function renewEtag(key: string): void {
  if (!enabled || dueForRenewal.size === 0) return
  const name = nameFor(key)
  // Only the sweep, which has made the folder by then, puts a name in.
  if (!dueForRenewal.delete(name)) return
  try {
    const now = new Date()
    utimesSync(join(resolvedSchemaDir as string, name), now, now)
  } catch {
    /* swept by another run in the meantime, or not ours to write */
  }
}

/** Forget the entry for `key`. False when there was none, or it can't be removed. */
export function dropEtag(key: string): boolean {
  const file = etagFileFor(key)
  if (!file) return false
  try {
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

/** No entry of `writeKept` comes near this: a bigger file is not one. */
const MAX_KEPT_BYTES = 1024 * 1024

/**
 * What `writeKept` stored for `key`, for something that is worth remembering but never needed: it
 * comes and goes with the entries above, swept and switched off like them. Undefined when there is
 * none or it can't be read. Whoever reads it checks its shape.
 */
export function readKept(key: string): unknown {
  if (!enabled) return undefined
  try {
    const file = fileFor(key)
    if (statSync(file).size > MAX_KEPT_BYTES) return undefined
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

export function writeKept(key: string, value: unknown): void {
  if (!enabled) return
  try {
    writeFileSync(fileFor(key), JSON.stringify(value))
  } catch {
    /* best-effort */
  }
}

/** Test/maintenance helper: the resolved cache directory. */
export function etagCacheDir(): string {
  return cacheDir()
}
