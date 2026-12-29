import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { httpRequestFollowing } from '../../../../src/shared/http/redirect'
import {
  endOfDocumentFromNative,
  endOfDocumentFromNode,
} from '../../../../src/shared/registry/npm-registry'
import {
  configureNativeCore,
  detectHost,
  type NativeTransport,
  nativeAbi,
  nativeTransport,
  setRustCoreEnvironment,
} from '../../../../src/shared/registry/rust-core'
import { parseVersions } from '../../../../src/shared/versions'

// The real native transport against a local registry stand-in. Skipped where
// the addon is not built; INUP_PARITY_REQUIRED=1 (CI) turns that into a failure.
const abi = nativeAbi(detectHost())
const devBuild = abi
  ? join(__dirname, '..', '..', '..', '..', 'native', 'out', `inup.${abi}.node`)
  : null
const built = devBuild !== null && existsSync(devBuild)
const required = process.env.INUP_PARITY_REQUIRED === '1'
const testRequire = createRequire(__filename)

type Handler = (res: ServerResponse, headers: IncomingHttpHeaders) => void

const packument = {
  name: 'demo',
  versions: {
    '1.0.0': {},
    '1.2.0': { deprecated: 'use 2.x' },
    '2.0.0-rc.1': {},
  },
}
const body = Buffer.from(JSON.stringify(packument))
const expected = parseVersions(body.toString('utf8'))

describe.skipIf(!built && !required)('native transport parity', () => {
  let server: Server
  let base = ''
  let tmp = ''
  const routes = new Map<string, Handler>()
  const seen = new Map<string, IncomingHttpHeaders>()
  let transport: NativeTransport

  beforeAll(async () => {
    configureNativeCore({ enabled: true })
    setRustCoreEnvironment({ load: testRequire, download: async () => 'unused' })
    const loaded = nativeTransport()
    if (!loaded) throw new Error('native transport failed to load')
    transport = loaded
    tmp = mkdtempSync(join(tmpdir(), 'inup-transport-'))
    server = createServer((req, res) => {
      const path = req.url ?? ''
      seen.set(path, req.headers)
      const handler = routes.get(path)
      if (handler) handler(res, req.headers)
      else res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    configureNativeCore({ enabled: false })
    setRustCoreEnvironment(null)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(tmp, { recursive: true, force: true })
  })

  const fetchPath = (path: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    transport.fetch({ url: `${base}${path}`, cacheFile: null, ...extra }, signal)

  it.each([
    ['identity', (b: Buffer) => b],
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const)(
    'decodes a %s 200, writes the cache entry and counts bytes',
    async (encoding, compress) => {
      const payload = compress(body)
      routes.set(`/ok-${encoding}`, (res) =>
        res
          .writeHead(200, {
            'content-type': 'application/json',
            etag: `W/"${encoding}"`,
            ...(encoding === 'identity' ? {} : { 'content-encoding': encoding }),
          })
          .end(payload)
      )
      const cacheFile = join(tmp, `ok-${encoding}.json`)
      transport.takeReceivedBytes()

      const outcome = await fetchPath(`/ok-${encoding}`, {
        cacheFile,
        authorization: 'Bearer token',
      })

      expect(outcome.kind).toBe('success')
      expect(JSON.parse(outcome.dataJson ?? 'null')).toEqual(JSON.parse(JSON.stringify(expected)))
      expect(outcome.revalidated).toBe(false)
      expect(outcome.bytes).toBe(payload.length)
      expect(transport.takeReceivedBytes()).toBe(payload.length)
      expect(readFileSync(cacheFile, 'utf8')).toBe(
        JSON.stringify({ etag: `W/"${encoding}"`, data: expected })
      )
      const headers = seen.get(`/ok-${encoding}`)
      expect(headers?.accept).toBe('application/vnd.npm.install-v1+json')
      expect(headers?.['accept-encoding']).toBe('gzip, deflate, br')
      expect(headers?.authorization).toBe('Bearer token')
      expect(headers?.['if-none-match']).toBeUndefined()
    }
  )

  it('asks for the full document and keeps its publish times', async () => {
    const full = {
      ...packument,
      time: { created: 'c', '1.0.0': '2020-01-01T00:00:00.000Z', '1.2.0': 'b' },
    }
    const parsed = parseVersions(JSON.stringify(full))
    routes.set('/full', (res) =>
      res
        .writeHead(200, { etag: 'W/"full"', 'content-encoding': 'br' })
        .end(brotliCompressSync(Buffer.from(JSON.stringify(full))))
    )
    const cacheFile = join(tmp, 'full.json')

    const outcome = await fetchPath('/full', { cacheFile, fullMetadata: true })

    expect(parsed.publishTimes).toBeDefined()
    expect(JSON.parse(outcome.dataJson ?? 'null')).toEqual(JSON.parse(JSON.stringify(parsed)))
    expect(readFileSync(cacheFile, 'utf8')).toBe(JSON.stringify({ etag: 'W/"full"', data: parsed }))
    expect(seen.get('/full')?.accept).toBe('application/json')
  })

  it('revalidates with the stored ETag and reuses the cached data on 304', async () => {
    const cacheFile = join(tmp, 'revalidate.json')
    writeFileSync(cacheFile, JSON.stringify({ etag: 'W/"v7"', data: expected }))
    routes.set('/revalidate', (res, headers) =>
      headers['if-none-match'] === 'W/"v7"' ? res.writeHead(304).end() : res.writeHead(500).end()
    )

    const outcome = await fetchPath('/revalidate', { cacheFile })

    expect(outcome).toMatchObject({ kind: 'success', revalidated: true, bytes: 0, status: 304 })
    expect(JSON.parse(outcome.dataJson ?? 'null')).toEqual(JSON.parse(JSON.stringify(expected)))
  })

  it('ignores unreadable cache entries (no conditional request)', async () => {
    const cacheFile = join(tmp, 'corrupt.json')
    writeFileSync(cacheFile, '{not json')
    routes.set('/corrupt-cache', (res) => res.writeHead(200).end(body))
    const outcome = await fetchPath('/corrupt-cache', { cacheFile })
    expect(outcome.kind).toBe('success')
    expect(seen.get('/corrupt-cache')?.['if-none-match']).toBeUndefined()
  })

  it.each([
    [304, 'not-found'],
    [400, 'not-found'],
    // The status is what tells a refusal apart; the JS side reads it.
    [401, 'not-found'],
    [403, 'not-found'],
    [404, 'not-found'],
    [408, 'retryable'],
    [500, 'retryable'],
    [502, 'retryable'],
    [429, 'congested'],
    [503, 'congested'],
  ])('classifies HTTP %i as %s, like the undici transport', async (status, kind) => {
    routes.set(`/status-${status}`, (res) =>
      res.writeHead(status, status === 429 ? { 'retry-after': '7' } : {}).end()
    )
    const outcome = await fetchPath(`/status-${status}`)
    expect(outcome.kind).toBe(kind)
    expect(outcome.status).toBe(status)
    if (status === 429) expect(outcome.retryAfter).toBe('7')
  })

  it('reports an undecodable body as transient and writes no cache entry', async () => {
    routes.set('/garbage', (res) => res.writeHead(200, { etag: 'W/"g"' }).end('{"versions":'))
    const cacheFile = join(tmp, 'garbage.json')
    const outcome = await fetchPath('/garbage', { cacheFile })
    expect(outcome).toMatchObject({ kind: 'transient', errorClass: 'decode' })
    expect(existsSync(cacheFile)).toBe(false)
  })

  it('times out a stalled response as transient', async () => {
    routes.set('/stall', () => {})
    const outcome = await fetchPath('/stall', { headersTimeoutMs: 150 })
    expect(outcome).toMatchObject({ kind: 'transient', errorClass: 'timeout' })
  })

  it('times out a body that stops halfway, and not one that keeps coming', async () => {
    routes.set('/half', (res) => {
      res.writeHead(200, { 'content-length': String(body.length) })
      res.write(body.subarray(0, 10))
    })
    const half = await fetchPath('/half', { headersTimeoutMs: 150 })
    expect(half).toMatchObject({ kind: 'transient', errorClass: 'timeout' })

    routes.set('/trickle', (res) => {
      res.writeHead(200)
      const pieces = Array.from({ length: 10 }, (_, i) =>
        body.subarray((i * body.length) / 10, ((i + 1) * body.length) / 10)
      )
      const timer = setInterval(() => {
        res.write(pieces.shift())
        if (pieces.length > 0) return
        clearInterval(timer)
        res.end()
      }, 50)
    })
    const trickle = await fetchPath('/trickle', { headersTimeoutMs: 300 })
    expect(trickle).toMatchObject({ kind: 'success' })
  })

  it('reports a refused connection as transient', async () => {
    // Port 1, not one that was just freed: another test's server can be given that one.
    const outcome = await transport.fetch({ url: 'http://127.0.0.1:1/x', cacheFile: null })
    expect(outcome).toMatchObject({ kind: 'transient', errorClass: 'connect' })
  })

  it('asks for the undici fallback when TLS cannot be established', async () => {
    routes.set('/tls', (res) => res.writeHead(200).end(body))
    const outcome = await transport.fetch({
      url: `${base.replace('http:', 'https:')}/tls`,
      cacheFile: null,
    })
    expect(outcome).toMatchObject({ kind: 'fallback', errorClass: 'tls' })
  })

  // The address of a registry may hold a token, and `Referer` would repeat it at the next host.
  /** What each transport makes of the same answers to the request for the last 10 bytes. */
  async function bothEnds(path: string, signal?: AbortSignal) {
    const target = { origin: base, pathPrefix: '', authHeader: 'Bearer token' }
    transport.takeReceivedBytes()
    const native = await endOfDocumentFromNative(transport, target, path, 10, signal)
    const sentByCore = seen.get(path)
    const nativeBytes = transport.takeReceivedBytes()
    let nodeBytes = 0
    const node = await endOfDocumentFromNode(target, path, 10, (chunk) => (nodeBytes += chunk))
    const sentByNode = seen.get(path)
    for (const header of ['accept', 'accept-encoding', 'range', 'authorization']) {
      expect(sentByCore?.[header], header).toBe(sentByNode?.[header])
    }
    const timeless = (answer: object | null) => ({ ...answer, latencyMs: undefined })
    expect(timeless(native)).toEqual(timeless(node))
    return { answer: native, nativeBytes, nodeBytes }
  }

  const part =
    (headers: Record<string, string>, sent = '0123456789'): Handler =>
    (res) =>
      res.writeHead(206, { etag: '"full"', ...headers }).end(sent)
  const range = (value: string) => ({ 'content-range': value })

  it('takes the same end of a document from the same answer', async () => {
    routes.set('/end', part(range('bytes 90-99/100')))
    const { answer, nativeBytes, nodeBytes } = await bothEnds('/end')
    expect(answer).toMatchObject({ kind: 'end', text: '0123456789', etag: '"full"', bytes: 10 })
    expect(seen.get('/end')).toMatchObject({ range: 'bytes=-10', 'accept-encoding': 'identity' })
    expect([nativeBytes, nodeBytes]).toEqual([10, 10])
  })

  it.each<[string, Handler, string]>([
    ['identity', part({ ...range('bytes 90-99/100'), 'content-encoding': 'identity' }), 'end'],
    ['no etag', (res) => res.writeHead(206, range('bytes 90-99/100')).end('0123456789'), 'end'],
    ['the whole of a small one', part(range('bytes 0-3/4'), 'abcd'), 'end'],
    ['another part', part(range('bytes 0-9/100')), 'refused'],
    ['more than asked for', part(range('bytes 80-99/100'), 'x'.repeat(20)), 'refused'],
    ['less than it says', part(range('bytes 90-99/100'), 'short'), 'refused'],
    ['more than it says', part(range('bytes 90-99/100'), 'x'.repeat(99)), 'refused'],
    ['no range', part({}), 'refused'],
    ['gzip', part({ ...range('bytes 90-99/100'), 'content-encoding': 'gzip' }), 'refused'],
    ['the whole document', (res) => res.writeHead(200).end(body), 'refused'],
    ['not found', (res) => res.writeHead(404).end(), 'refused'],
    ['not satisfiable', (res) => res.writeHead(416).end(), 'refused'],
    ['an error', (res) => res.writeHead(500).end(), 'retryable'],
    ['busy', (res) => res.writeHead(503).end(), 'congested'],
    ['too many', (res) => res.writeHead(429, { 'retry-after': '7' }).end(), 'congested'],
    ['a dropped connection', (res) => res.destroy(), 'transient'],
  ])('comes to the same for %s', async (name, handler, kind) => {
    const path = `/end-${name.replaceAll(' ', '-')}`
    routes.set(path, handler)
    expect((await bothEnds(path)).answer?.kind).toBe(kind)
  })

  it('cancels a range request', async () => {
    routes.set('/end-slow', (res) => {
      res.writeHead(206, range('bytes 0-9/10'))
      res.write('01')
    })
    const controller = new AbortController()
    const target = { origin: base, pathPrefix: '' }
    const pending = endOfDocumentFromNative(transport, target, '/end-slow', 10, controller.signal)
    setTimeout(() => controller.abort(new Error('cancelled')), 50)
    await expect(pending).rejects.toThrow('cancelled')
  })

  it('follows a redirect to another origin without the token and the address', async () => {
    const other = createServer((req, res) => {
      seen.set(`other${req.url}`, req.headers)
      res.writeHead(200).end(body)
    })
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
    routes.set('/s3cret/moved', (res) =>
      res.writeHead(307, { location: `${elsewhere}/demo` }).end()
    )

    const outcome = await fetchPath('/s3cret/moved', { authorization: 'Bearer token' })
    other.closeAllConnections()
    await new Promise((resolve) => other.close(resolve))

    expect(outcome.kind).toBe('success')
    expect(seen.get('/s3cret/moved')?.authorization).toBe('Bearer token')
    expect(seen.get('other/demo')?.authorization).toBeUndefined()
    expect(seen.get('other/demo')?.referer).toBeUndefined()
  })

  // The core follows a chain as the JS transport does, or gives it to that one ('fallback') before
  // anything has gone where it would not go.
  it.each<[string, ('own' | 'other')[], string]>([
    ['another origin, and on there', ['other', 'other'], 'fallback'],
    ['another origin, and back', ['other', 'own'], 'fallback'],
    ['the same origin, then another', ['own', 'other'], 'success'],
    ['the same origin twice', ['own', 'own'], 'success'],
    ['another origin once', ['other'], 'success'],
  ])('sends the token where the JS transport does: %s', async (_, chain, kind) => {
    const received: [string, string, string | undefined][] = []
    const locations = new Map<string, string>()
    const answer = (who: string) => (req: IncomingMessage, res: ServerResponse) => {
      received.push([who, req.url ?? '', req.headers.authorization])
      const location = locations.get(`${who}${req.url}`)
      if (location) res.writeHead(307, { location }).end()
      else res.writeHead(200, { etag: 'W/"1"' }).end(body)
    }
    const servers = { own: createServer(answer('own')), other: createServer(answer('other')) }
    const origins = { own: '', other: '' }
    for (const who of ['own', 'other'] as const) {
      await new Promise<void>((resolve) => servers[who].listen(0, '127.0.0.1', resolve))
      origins[who] = `http://127.0.0.1:${(servers[who].address() as AddressInfo).port}`
    }
    let from: 'own' | 'other' = 'own'
    let path = '/start'
    for (const [hop, to] of chain.entries()) {
      locations.set(`${from}${path}`, `${origins[to]}/hop${hop}`)
      from = to
      path = `/hop${hop}`
    }
    const headers = { authorization: 'Bearer token' }

    const response = await httpRequestFollowing(origins.own, {
      path: '/start',
      headers,
      silenceTimeoutMs: 5000,
    })
    await response.body.dump()
    const byJs = received.splice(0)
    const outcome = await transport.fetch({
      url: `${origins.own}/start`,
      cacheFile: null,
      ...headers,
    })

    for (const server of Object.values(servers)) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
    // Away from the first origin, the token never comes again.
    const away = byJs.findIndex(([who]) => who === 'other')
    expect(byJs.map(([, , token]) => token)).toEqual(
      byJs.map((_, index) => (away < 0 || index < away ? 'Bearer token' : undefined))
    )
    expect(byJs).toHaveLength(chain.length + 1)
    if (outcome.kind === 'fallback') expect(received).toEqual(byJs.slice(0, received.length))
    else expect(received).toEqual(byJs)
    expect(outcome.kind).toBe(kind)
  })

  it('leaves the address out of what it says about a failure', async () => {
    for (const url of [
      `${base.replace('http:', 'https:')}/s3cret/demo`,
      'http://127.0.0.1:9/s3cret/demo',
    ]) {
      const outcome = await transport.fetch({ url, cacheFile: null })
      expect(outcome.error).toBeTruthy()
      expect(outcome.error).not.toContain('s3cret')
    }
  })

  it('resolves as cancelled when the signal aborts mid-download', async () => {
    routes.set('/slow', (res) => {
      res.writeHead(200)
      res.write(body.subarray(0, 10))
    })
    const controller = new AbortController()
    const pending = fetchPath('/slow', {}, controller.signal)
    setTimeout(() => controller.abort(), 50)
    expect((await pending).kind).toBe('cancelled')
  })
})
