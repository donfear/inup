import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { gunzipSync, gzipSync } from 'node:zlib'
import semver from 'semver'

const HOUR = 3_600_000

/**
 * An npm registry on this machine with made-up packages, for what depends on publish times and
 * security advisories. inup and the real package managers can both use it, so this is plain
 * JavaScript: `test/e2e` runs without a build step.
 *
 * `packages` has the hours since each version came out, `advisories` what the audit answers.
 * `latest` is on the highest stable version, unless `tags` has another for the package, or null for
 * none. `deprecated` has the message of each deprecated version.
 *
 * @param {Record<string, Record<string, number>>} packages
 * @param {Record<string, { severity: string, vulnerable_versions: string }>} advisories
 * @param {{ tags?: Record<string, string | null>, deprecated?: Record<string, Record<string, string>> }} more
 */
export async function startRegistry(
  packages,
  advisories = {},
  { tags = {}, deprecated = {} } = {}
) {
  const registry = {
    url: '',
    auditStatus: 200,
    /** How many more requests to the audit are answered with 200, whatever `auditStatus` is. */
    auditsAnswered: 0,
    /** Awaited before an answer, with the path or the audit's question: a test holds one with it. */
    hold: async (_asked) => {},
    close: async () => {},
  }

  // Like npm's: only about the versions that were asked about, and with the same id every time.
  // Unlike npm's, also about prereleases.
  const advisoryFor = (name, versions) => {
    const advisory = advisories[name]
    const isAffected = (version) =>
      semver.satisfies(version, advisory.vulnerable_versions, { includePrerelease: true })
    if (!advisory || !versions.some(isAffected)) return undefined
    const id = Object.keys(advisories).indexOf(name)
    return { id, title: name, url: `u/${name}`, ...advisory }
  }

  const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(String(request.url), 'http://localhost').pathname)
    const answer = (body, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }

    if (request.method === 'POST') {
      const chunks = []
      request.on('data', (chunk) => chunks.push(chunk))
      request.on('end', async () => {
        const raw = Buffer.concat(chunks)
        const zipped = request.headers['content-encoding'] === 'gzip'
        const asked = Object.entries(
          JSON.parse((zipped ? gunzipSync(raw) : raw).toString() || '{}')
        )
        await registry.hold(Object.fromEntries(asked))
        answer(
          Object.fromEntries(
            asked.flatMap(([name, versions]) => {
              const found = advisoryFor(name, versions)
              return found ? [[name, [found]]] : []
            })
          ),
          registry.auditsAnswered-- > 0 ? 200 : registry.auditStatus
        )
      })
      return
    }

    const [, tarName, tarVersion] = /^\/(.+)\/-\/(.+)\.tgz$/.exec(path) ?? []
    if (tarName) return response.end(tarball(tarName, tarVersion))

    const name = path.slice(1)
    await registry.hold(name)
    const ages = packages[name]
    if (!ages) return answer({ error: 'not found' }, 404)
    const versions = semver.rsort(Object.keys(ages))
    const highest = versions.find((v) => !semver.prerelease(v)) ?? versions[0]
    const latest = name in tags ? tags[name] : highest
    const document = {
      name,
      'dist-tags': latest === null ? {} : { latest },
      versions: Object.fromEntries(
        versions.map((version) => {
          const file = tarball(name, version)
          const hash = (algorithm, encoding) => createHash(algorithm).update(file).digest(encoding)
          const dist = {
            tarball: `${registry.url}${name}/-/${version}.tgz`,
            integrity: `sha512-${hash('sha512', 'base64')}`,
            shasum: hash('sha1', 'hex'),
          }
          const message = deprecated[name]?.[version]
          return [version, { name, version, dist, ...(message ? { deprecated: message } : {}) }]
        })
      ),
    }
    // As on the public registry, only the full document says when each version came out.
    if (request.headers.accept?.includes('application/vnd.npm.install-v1+json')) {
      return answer({ ...document, modified: new Date().toISOString() })
    }
    const published = Object.entries(ages).map(([version, hours]) => [
      version,
      new Date(Date.now() - hours * HOUR).toISOString(),
    ])
    answer({ ...document, time: Object.fromEntries(published) })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  registry.url = `http://127.0.0.1:${server.address().port}/`
  registry.close = async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  return registry
}

/** A package with nothing but its package.json in it. */
export function tarball(name, version) {
  const body = Buffer.from(JSON.stringify({ name, version }))
  const octal = (value, length) => `${value.toString(8).padStart(length - 1, '0')}\0`
  const header = Buffer.alloc(512)
  header.write('package/package.json', 0)
  header.write(octal(0o644, 8), 100)
  header.write(octal(0, 8), 108)
  header.write(octal(0, 8), 116)
  header.write(octal(body.length, 12), 124)
  header.write(octal(0, 12), 136)
  header.write(' '.repeat(8), 148) // the checksum counts as spaces while it is computed
  header.write('0', 156)
  header.write('ustar\x0000', 257)
  header.write(
    `${octal(
      header.reduce((sum, byte) => sum + byte, 0),
      7
    )} `,
    148
  )
  const padding = Buffer.alloc(512 - (body.length % 512) + 1024)
  return gzipSync(Buffer.concat([header, body, padding]))
}
