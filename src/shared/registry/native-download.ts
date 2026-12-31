import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { type HttpResponse, httpRequest } from '../http/http-request'
import { registryTargetFor } from './registry-config'

/**
 * Fallback for installs that came without the prebuilt native core: a released
 * inup lists it as an optional dependency, which `--omit=optional`, or a
 * lockfile written on another platform, can leave out. The first run that wants
 * it and finds none, installed or cached, downloads it.
 *
 * The addon comes from this platform's package (see nativePackageName) at
 * inup's own version. It is fetched from the configured npm registry and
 * verified twice: the tarball against the registry's published sha512 (the
 * check npm install performs), then the addon against the hash pinned in this
 * inup release (native-integrity.ts). The registry can only vouch for itself,
 * and a project's .npmrc can point it anywhere. The addon is then extracted
 * into the user cache so later runs load it directly.
 */

const gunzipAsync = promisify(gunzip)

const TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 3
/** A platform package is ~1.5 MB; anything far larger is not ours. */
const MAX_TARBALL_BYTES = 64 * 1024 * 1024

export class NativeDownloadError extends Error {
  override readonly name = 'NativeDownloadError'
}

/**
 * npm package holding the addon for a napi-rs platform suffix. Windows
 * packages cannot use the `win32-*-msvc` suffix: npm's spam detection rejects
 * those names, so they are published as `inup-windows-<arch>`. The addon file
 * inside keeps the napi-rs name (`inup.win32-x64-msvc.node`).
 */
export function nativePackageName(abi: string): string {
  const windows = /^win32-(x64|arm64)-msvc$/.exec(abi)
  return windows ? `inup-windows-${windows[1]}` : `inup-${abi}`
}

/** Where the addon for `version`/`abi` is cached. */
export function nativeCoreFile(cacheRoot: string, version: string, abi: string): string {
  return join(cacheRoot, 'native', version, `inup.${abi}.node`)
}

async function readAll(response: HttpResponse): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_TARBALL_BYTES) {
      throw new NativeDownloadError('download exceeds the size limit')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function get(
  url: URL,
  headers: Record<string, string>,
  redirects = 0
): Promise<HttpResponse> {
  const response = await httpRequest(url.origin, {
    path: `${url.pathname}${url.search}`,
    headers,
    silenceTimeoutMs: TIMEOUT_MS,
  })
  const location = response.headers.location
  if (response.statusCode >= 300 && response.statusCode < 400 && location) {
    await response.body.dump()
    if (redirects >= MAX_REDIRECTS) throw new NativeDownloadError('too many redirects')
    const next = new URL(location, url)
    // Credentials never follow a redirect to another origin.
    const nextHeaders =
      next.origin === url.origin
        ? headers
        : Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'authorization'))
    return get(next, nextHeaders, redirects + 1)
  }
  if (response.statusCode !== 200) {
    await response.body.dump()
    // The origin only: the path, the query and a `user:password@` may each hold a token.
    throw new NativeDownloadError(`GET ${url.origin} returned ${response.statusCode}`)
  }
  return response
}

/**
 * `get`, read to the end. Where a variable gave the registry's address, an error names neither it
 * nor what came from it, such as a link to the tarball or a host that was not found.
 */
async function fetchAll(
  url: URL,
  headers: Record<string, string>,
  shown: string | undefined
): Promise<Buffer> {
  try {
    return await readAll(await get(url, headers))
  } catch (error) {
    if (shown === undefined) throw error
    throw new NativeDownloadError(`the download from ${shown} failed`)
  }
}

/** The tarball URL and integrity npm publishes for `name@version`. */
async function resolveTarball(name: string, version: string) {
  const target = registryTargetFor(name)
  if (!target) throw new NativeDownloadError(`the npm config has no usable registry for ${name}`)
  const headers: Record<string, string> = { accept: 'application/vnd.npm.install-v1+json' }
  if (target.authHeader) headers.authorization = target.authHeader
  const packumentUrl = new URL(`${target.origin}${target.pathPrefix}/${name}`)
  const answer = await fetchAll(packumentUrl, headers, target.shown)
  const packument = JSON.parse(answer.toString('utf8'))
  const dist = packument?.versions?.[version]?.dist
  if (typeof dist?.tarball !== 'string' || typeof dist?.integrity !== 'string') {
    throw new NativeDownloadError(`${name}@${version} is not published`)
  }
  const tarball = new URL(dist.tarball)
  return {
    tarball,
    shown: target.shown,
    integrity: dist.integrity as string,
    // npm sends registry credentials only to the registry's own origin.
    headers:
      tarball.origin === target.origin && target.authHeader
        ? { authorization: target.authHeader }
        : ({} as Record<string, string>),
  }
}

/** SRI sha512 of `data`, the form of inup's pinned native core hashes. */
export function sha512Integrity(data: Buffer): string {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`
}

/** Throws unless `data` matches a sha512 entry of the SRI string. */
export function verifyIntegrity(data: Buffer, integrity: string): void {
  const expected = integrity
    .split(/\s+/)
    .filter((entry) => entry.startsWith('sha512-'))
    .map((entry) => entry.slice('sha512-'.length).split('?')[0])
  if (expected.length === 0) {
    throw new NativeDownloadError('no sha512 integrity published')
  }
  const actual = createHash('sha512').update(data).digest('base64')
  if (!expected.includes(actual)) {
    throw new NativeDownloadError('integrity check failed')
  }
}

/** The content of `path` inside an (uncompressed) tar archive, or null. */
export function extractTarEntry(tar: Buffer, path: string): Buffer | null {
  const text = (start: number, length: number) =>
    tar.toString('utf8', start, start + length).replace(/\0.*$/s, '')
  let offset = 0
  while (offset + 512 <= tar.length) {
    const name = text(offset, 100)
    if (name === '') return null // end-of-archive marker
    const prefix = text(offset + 345, 155)
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8)
    const type = text(offset + 156, 1)
    const fullName = prefix ? `${prefix}/${name}` : name
    const start = offset + 512
    if ((type === '0' || type === '') && fullName === path) {
      return tar.subarray(start, start + size)
    }
    offset = start + Math.ceil(size / 512) * 512
  }
  return null
}

/**
 * Download, verify and cache the addon for this platform. Old versions in the
 * cache are removed once the new one is in place.
 */
export async function downloadNativeCore(options: {
  cacheRoot: string
  version: string
  abi: string
  /** The addon's pinned sha512 (SRI) from native-integrity.ts. */
  integrity: string
}): Promise<string> {
  const name = nativePackageName(options.abi)
  const { tarball, shown, integrity, headers } = await resolveTarball(name, options.version)
  const archive = await fetchAll(tarball, headers, shown)
  verifyIntegrity(archive, integrity)
  const addon = extractTarEntry(await gunzipAsync(archive), `package/inup.${options.abi}.node`)
  if (!addon) {
    throw new NativeDownloadError(`${name}@${options.version} has no inup.${options.abi}.node`)
  }
  if (sha512Integrity(addon) !== options.integrity) {
    throw new NativeDownloadError(
      `${name}@${options.version} does not match the native core released with this inup`
    )
  }

  const file = nativeCoreFile(options.cacheRoot, options.version, options.abi)
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, addon)
  renameSync(temp, file)

  const versionsDir = join(options.cacheRoot, 'native')
  for (const entry of readdirSync(versionsDir)) {
    if (entry !== options.version) {
      rmSync(join(versionsDir, entry), { recursive: true, force: true })
    }
  }
  return file
}
