import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import semver from 'semver'

export interface Release {
  version: string
  /** Days since it was published. Long ago when left out. */
  ageDays?: number
  deprecated?: string
  engines?: string
  peerDependencies?: Record<string, string>
}

export interface Advisory {
  title: string
  severity: 'info' | 'low' | 'moderate' | 'high' | 'critical'
  vulnerable: string
}

/** How a package's lookup goes wrong. `hang` never answers. */
export type Fault = 'missing' | 'error' | 'garbage' | 'hang'

export interface LabPackage {
  name: string
  releases: Release[]
  description?: string
  advisories?: Advisory[]
  /** GitHub release notes by version. */
  notes?: Record<string, string>
  fault?: Fault
  /** Dist-tags. Without them `latest` is on the highest version. */
  tags?: Record<string, string>
}

/**
 * How the network behaves:
 * - `instant`     no delay
 * - `home`        25-85 ms, a normal connection
 * - `slow`        250-1150 ms
 * - `reverse`     the end of the list answers first, the worst case for a list that is sorted
 * - `stragglers`  `home`, except that three packages take 3 s
 * - `flaky`       `home`, every fourth package answers 503 the first time, and the first advisory
 *                 request loses its connection
 * - `no-ranges`   a range request gets the whole document, as from a registry that has no ranges
 * - `down`        every connection is dropped
 */
export const NETWORKS = [
  'instant',
  'home',
  'slow',
  'reverse',
  'stragglers',
  'flaky',
  'no-ranges',
  'down',
] as const
export type Network = (typeof NETWORKS)[number]

export interface LoggedRequest {
  /** Milliseconds since the server started. */
  at: number
  method: string
  path: string
  status: number
}

export interface LabRegistry {
  origin: string
  requests: LoggedRequest[]
  /**
   * For each advisory request, in the order they came: 1 when no advisory answer had left before it,
   * else one more than the latest of those that had. A second round waited for the first answer.
   */
  advisoryRounds: number[]
  /**
   * From now on an advisory request is answered only when no lookup is open and nothing has been
   * asked for this long, so that what did not wait for the answer has left before it.
   */
  holdAdvisories(quietMs: number): void
  /** Requests received and not answered yet, without the ones that never will be. */
  pending: () => number
  close: () => Promise<void>
}

const NEWEST_INUP = '999.0.0'

/** The same number in [0, 1) for the same text, whatever order requests come in. */
export function fraction(text: string): number {
  return createHash('sha1').update(text).digest().readUInt32BE() / 2 ** 32
}

// Ages count from here, so that a package that did not change answers the same bytes every time.
const NOW = Date.now()

function publishedAt(release: Release): string {
  const daysAgo = release.ageDays ?? 400
  return new Date(NOW - daysAgo * 86_400_000).toISOString()
}

const repositoryOf = (pkg: LabPackage) => `lab/${pkg.name.replace(/^@/, '').replace('/', '-')}`

function manifest(pkg: LabPackage, release: Release, origin: string) {
  return {
    name: pkg.name,
    version: release.version,
    description: pkg.description ?? `The ${pkg.name} package.`,
    homepage: `https://example.test/${pkg.name}`,
    repository: { type: 'git', url: `git+https://github.com/${repositoryOf(pkg)}.git` },
    license: 'MIT',
    ...(release.deprecated && { deprecated: release.deprecated }),
    ...(release.engines && { engines: { node: release.engines } }),
    ...(release.peerDependencies && { peerDependencies: release.peerDependencies }),
    dist: { tarball: `${origin}/${pkg.name}/-/${release.version}.tgz`, shasum: '0'.repeat(40) },
  }
}

function tagsOf(pkg: LabPackage) {
  const highest = pkg.releases.map((r) => r.version).sort(semver.rcompare)[0]
  return { latest: highest, ...pkg.tags }
}

/** When the first and the last version were published. npm keeps both beside the other times. */
function changes(pkg: LabPackage) {
  const times = pkg.releases.map(publishedAt).sort()
  return { created: times[0], modified: times[times.length - 1] }
}

/** The abbreviated document: what an install needs, and when the package last changed. */
function abbreviated(pkg: LabPackage, origin: string) {
  const versions = pkg.releases.map((release) => {
    const { name, version, deprecated, engines, peerDependencies, dist } = manifest(
      pkg,
      release,
      origin
    )
    return [version, { name, version, deprecated, engines, peerDependencies, dist }]
  })
  return {
    name: pkg.name,
    'dist-tags': tagsOf(pkg),
    modified: changes(pkg).modified,
    versions: Object.fromEntries(versions),
  }
}

function packument(pkg: LabPackage, origin: string) {
  const tags = tagsOf(pkg)
  return {
    ...manifest(pkg, { version: tags.latest }, origin),
    'dist-tags': tags,
    versions: Object.fromEntries(
      pkg.releases.map((release) => [release.version, manifest(pkg, release, origin)])
    ),
    time: {
      ...changes(pkg),
      ...Object.fromEntries(pkg.releases.map((r) => [r.version, publishedAt(r)])),
    },
  }
}

/** Answers what inup asks npm, GitHub and the download counter, for the packages given. */
export async function startRegistry(
  packages: LabPackage[],
  network: Network = 'instant'
): Promise<LabRegistry> {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]))
  const byRepository = new Map(packages.map((pkg) => [repositoryOf(pkg), pkg]))
  const listed = [...byName.keys()].sort()
  const stragglers = new Set([0.2, 0.5, 0.8].map((at) => listed[Math.floor(at * listed.length)]))
  const requests: LoggedRequest[] = []
  let pending = 0
  let hanging = 0
  const attempts = new Map<string, number>()
  const started = performance.now()
  const advisoryRounds: number[] = []
  let answeredRound = 0
  let held = 0
  let advisoryLost = false
  let quietMs = 0
  let lastAsked = started

  function whenQuiet(answer: () => void, response: ServerResponse): void {
    if (response.destroyed) return
    const busy = pending - hanging - held > 0
    const rest = quietMs - (performance.now() - lastAsked)
    if (quietMs > 0 && (busy || rest > 0)) {
      setTimeout(whenQuiet, Math.max(rest, 10), answer, response)
    } else answer()
  }

  function delayFor(name: string): number {
    const spread = fraction(name)
    switch (network) {
      case 'slow':
        return 250 + 900 * spread
      case 'reverse':
        return 1500 * (1 - listed.indexOf(name) / listed.length)
      case 'stragglers':
        return stragglers.has(name) ? 3000 : 25 + 60 * spread
      case 'home':
      case 'flaky':
        return 25 + 60 * spread
      default:
        return 0
    }
  }

  function send(request: IncomingMessage, response: ServerResponse, status: number, body: unknown) {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    const etag = `"${createHash('sha1').update(text).digest('hex')}"`
    const known = status === 200 && request.headers['if-none-match'] === etag
    const code = known ? 304 : status
    requests.push({
      at: Math.round(performance.now() - started),
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      status: code,
    })
    if (known) {
      response.writeHead(304, { etag }).end()
      return
    }
    // As npm: the end of a document comes uncompressed, whatever else the request accepts.
    const suffix = /^bytes=-(\d+)$/.exec(request.headers.range ?? '')?.[1]
    if (suffix && status === 200 && network !== 'no-ranges') {
      const whole = Buffer.from(text)
      const part = whole.subarray(Math.max(0, whole.length - Number(suffix)))
      const range = `bytes ${whole.length - part.length}-${whole.length - 1}/${whole.length}`
      requests[requests.length - 1].status = 206
      response.writeHead(206, { etag, 'content-type': 'application/json', 'content-range': range })
      response.end(part)
      return
    }
    const zipped = /\bgzip\b/.test(String(request.headers['accept-encoding']))
    response.writeHead(code, {
      'content-type': 'application/json',
      etag,
      ...(zipped && { 'content-encoding': 'gzip' }),
    })
    response.end(zipped ? gzipSync(text) : text)
  }

  function advisoriesFor(asked: Record<string, string[]>) {
    const found: Record<string, unknown[]> = {}
    for (const [name, versions] of Object.entries(asked)) {
      const matching = (byName.get(name)?.advisories ?? []).filter((advisory) =>
        versions.some((version) => semver.satisfies(version, advisory.vulnerable))
      )
      if (matching.length === 0) continue
      found[name] = matching.map((advisory, index) => ({
        id: Math.floor(fraction(name) * 1e6) + index,
        title: advisory.title,
        severity: advisory.severity,
        url: `https://github.com/advisories/GHSA-lab-${index}`,
        vulnerable_versions: advisory.vulnerable,
      }))
    }
    return found
  }

  /** What npm's registry and Yarn's answer: the probe sends inup's requests for them here. */
  const PUBLIC = /^registry\.(?:npmjs\.org|yarnpkg\.com)\/(.*)$/

  /** Requests the probe redirected here: `/<host>/<path>`. */
  function publicHost(request: IncomingMessage, response: ServerResponse, path: string) {
    const release = /^api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases(\/tags\/(.+?))?(\?|$)/
    const match = release.exec(path)
    if (match) {
      const notes = byRepository.get(match[1])?.notes ?? {}
      const all = Object.entries(notes).map(([version, body]) => ({
        tag_name: `v${version}`,
        body,
      }))
      if (!match[3]) {
        send(request, response, 200, path.includes('&page=1') ? all : [])
        return
      }
      const one = all.find((entry) => entry.tag_name === decodeURIComponent(match[3]))
      send(request, response, one ? 200 : 404, one ?? { message: 'Not Found' })
      return
    }
    if (path.startsWith('api.npmjs.org/downloads/')) {
      send(request, response, 200, { downloads: 1_234_567 })
      return
    }
    if (path === 'registry.npmjs.org/inup/latest') {
      send(request, response, 200, { version: NEWEST_INUP })
      return
    }
    const asked = PUBLIC.exec(path)?.[1]
    if (asked !== undefined) registry(request, response, asked)
    else send(request, response, 404, { message: 'Not Found' })
  }

  function registry(request: IncomingMessage, response: ServerResponse, path: string) {
    if (path === '-/npm/v1/security/advisories/bulk') {
      if (network === 'flaky' && !advisoryLost) {
        advisoryLost = true
        requests.push({
          at: Math.round(performance.now() - started),
          method: 'POST',
          path: request.url ?? '/',
          status: 0,
        })
        request.socket.destroy()
        return
      }
      const round = answeredRound + 1
      advisoryRounds.push(round)
      held++
      response.on('close', () => held--)
      const answer = () => {
        answeredRound = Math.max(answeredRound, round)
        send(request, response, 200, advisoriesFor(JSON.parse(body)))
      }
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => setTimeout(whenQuiet, delayFor('audit'), answer, response))
      return
    }
    lookup(request, response, decodeURIComponent(path))
  }

  function lookup(request: IncomingMessage, response: ServerResponse, path: string) {
    const [, name, version] = /^((?:@[^/]+\/)?[^/]+)(?:\/([^/]+))?$/.exec(path) ?? []
    const pkg = byName.get(name)
    if (!pkg || pkg.fault === 'missing') {
      send(request, response, 404, { error: 'Not found' })
      return
    }
    if (version) {
      const release = pkg.releases.find((candidate) => candidate.version === version)
      send(request, response, release ? 200 : 404, release && manifest(pkg, release, ''))
      return
    }
    const attempt = (attempts.get(name) ?? 0) + 1
    attempts.set(name, attempt)
    setTimeout(() => {
      if (pkg.fault === 'hang') {
        hanging++
        response.on('close', () => hanging--)
        return
      }
      if (pkg.fault === 'error') send(request, response, 500, { error: 'Broken' })
      else if (pkg.fault === 'garbage') send(request, response, 200, '{"versions": {"1.0.0"')
      else if (network === 'flaky' && attempt === 1 && fraction(`flaky ${name}`) < 0.25)
        send(request, response, 503, { error: 'Try again' })
      else if (String(request.headers.accept).includes('vnd.npm.install-v1'))
        send(request, response, 200, abbreviated(pkg, origin))
      else send(request, response, 200, packument(pkg, origin))
    }, delayFor(name))
  }

  const server = createServer((request, response) => {
    if (network === 'down') {
      request.socket.destroy()
      return
    }
    pending++
    lastAsked = performance.now()
    response.on('close', () => pending--)
    const path = (request.url ?? '/').slice(1)
    if (path.startsWith('__host/')) {
      publicHost(request, response, path.slice('__host/'.length))
      return
    }
    registry(request, response, path)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    origin,
    requests,
    advisoryRounds,
    holdAdvisories: (ms) => {
      quietMs = ms
    },
    pending: () => pending - hanging,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
