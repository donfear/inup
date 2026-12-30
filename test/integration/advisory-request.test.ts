import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { type AddressInfo, connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, deflateRawSync, deflateSync, gunzipSync, gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The advisory request as it goes over the wire: a real server on this machine, nothing between it
 * and inup. Only which registry to ask is said by the test, and the time limits are short.
 */

// The other tests answer this request through a stubbed `fetch`.
vi.unmock('../../src/shared/http/post')

const target = vi.hoisted(() => ({ origin: '', authHeader: undefined as string | undefined }))

vi.mock('../../src/shared/registry/registry-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/registry/registry-config')>()),
  registryTargetFor: () => ({ ...target, pathPrefix: '' }),
}))

vi.mock('../../src/shared/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/config')>()),
  AUDIT_TIMEOUT_MS: 400,
  AUDIT_BODY_TIMEOUT_MS: 800,
}))

import { VulnerabilityAuditController } from '../../src/features/audit/vulnerability-audit-controller'
import {
  fetchVulnerabilities,
  type RegistryAuditFailure,
} from '../../src/features/audit/vulnerability-checker'
import { createCliProject } from '../helpers/cli-project'

const HOLE = {
  id: 1,
  title: 'a hole',
  severity: 'high',
  url: 'https://github.com/advisories/GHSA-1',
  vulnerable_versions: '<2.0.0',
}
const ANSWER = JSON.stringify({ vuln: [HOLE] })
const PACKAGES = new Map([['vuln', '1.0.0']])

interface Asked {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
  socket: Socket
}

type Reply = (response: ServerResponse, asked: Asked) => void

const listening: (() => Promise<void>)[] = []

async function serve(reply: Reply, host = '127.0.0.1') {
  const asked: Asked[] = []
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk) => chunks.push(chunk))
    incoming.on('end', () => {
      const one = {
        method: String(incoming.method),
        url: String(incoming.url),
        headers: incoming.headers,
        body: String(Buffer.concat(chunks)),
        socket: incoming.socket,
      }
      asked.push(one)
      reply(response, one)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, host, resolve))
  listening.push(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const { port } = server.address() as AddressInfo
  return { asked, origin: `http://${host.includes(':') ? `[${host}]` : host}:${port}` }
}

const answer: Reply = (response) => {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(ANSWER)
}

async function ask(reply: Reply) {
  const server = await serve(reply)
  target.origin = server.origin
  return { ...server, ...(await audit()) }
}

async function audit() {
  const failures: RegistryAuditFailure[] = []
  const found = await fetchVulnerabilities(PACKAGES, { onFailure: (one) => failures.push(one) })
  return { found: found.get('vuln')?.vulnerabilities, messages: failures.map((one) => one.message) }
}

beforeEach(() => {
  target.authHeader = undefined
  // What the computer that runs this has set must not send these requests elsewhere.
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    vi.stubEnv(name, undefined as unknown as string)
  }
})

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const close of listening.splice(0)) await close()
})

describe('the advisory request', () => {
  it('posts the versions, with the token, and reads the advisories', async () => {
    target.authHeader = 'Bearer made-up'
    const { asked, found, messages } = await ask(answer)

    expect(found).toEqual([HOLE])
    expect(messages).toEqual([])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      method: 'POST',
      url: '/-/npm/v1/security/advisories/bulk',
      body: '{"vuln":["1.0.0"]}',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: 'Bearer made-up',
        'content-length': '18',
      },
    })
    expect(asked[0].headers['user-agent']).toBeTruthy()
  })

  it('asks a registry at an IPv6 address', async () => {
    const server = await serve(answer, '::1')
    target.origin = server.origin

    expect((await audit()).found).toEqual([HOLE])
  })

  it.each([
    ['gzip', gzipSync],
    ['x-gzip', gzipSync],
    ['br', brotliCompressSync],
    ['deflate', deflateSync],
    ['deflate', deflateRawSync],
    ['gzip, br', (text: string) => brotliCompressSync(gzipSync(text))],
  ])('reads an answer in %s', async (encoding, pack) => {
    const { asked, found, messages } = await ask((response) => {
      response.writeHead(200, { 'content-encoding': encoding })
      response.end(pack(ANSWER))
    })

    expect(messages).toEqual([])
    expect(found).toEqual([HOLE])
    expect(String(asked[0].headers['accept-encoding'])).toContain('gzip')
  })

  it('reads an answer that begins with a byte order mark', async () => {
    const { found } = await ask((response) => response.end(`\uFEFF${ANSWER}`))

    expect(found).toEqual([HOLE])
  })

  it('says that an answer which cannot be unpacked is no answer', async () => {
    const { found, messages } = await ask((response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' })
      response.end('not packed at all')
    })

    expect(found).toBeUndefined()
    expect(messages).toEqual(['terminated'])
  })

  it.each([
    ['with a length', { 'content-length': '500' }],
    ['in chunks', {}],
  ])('says that an answer cut off %s is no answer', async (_how, headers) => {
    const { found, messages } = await ask((response) => {
      response.writeHead(200, headers)
      response.write(ANSWER.slice(0, 20), () => response.socket?.destroy())
    })

    expect(found).toBeUndefined()
    expect(messages).toEqual(['terminated'])
  })

  it.each([429, 500, 503])('says that the registry answered %i', async (status) => {
    const { asked, found, messages } = await ask((response) => {
      response.writeHead(status, { 'retry-after': '1' }).end('{}')
    })

    expect(found).toBeUndefined()
    expect(messages).toEqual([`API returned HTTP ${status}`])
    expect(asked).toHaveLength(1)
  })

  it.each(['http', 'https'])('says that nothing answers there over %s', async (protocol) => {
    // Port 9 (discard) is closed on any developer machine or CI runner.
    target.origin = `${protocol}://127.0.0.1:9`

    expect(await audit()).toEqual({ found: undefined, messages: ['fetch failed'] })
  })

  it('gives up when no answer begins, and hangs up', async () => {
    let hungUp: Promise<unknown> | undefined
    const { found, messages } = await ask((_response, { socket }) => {
      hungUp = new Promise((resolve) => socket.once('close', resolve))
    })

    expect(found).toBeUndefined()
    expect(messages).toEqual(['no answer within 0.4 s'])
    await hungUp
  })

  it('gives up when the answer stops half way, and hangs up', async () => {
    let hungUp: Promise<unknown> | undefined
    const { found, messages } = await ask((response, { socket }) => {
      hungUp = new Promise((resolve) => socket.once('close', resolve))
      response.writeHead(200)
      response.write(ANSWER.slice(0, 20))
    })

    expect(found).toBeUndefined()
    expect(messages).toEqual(['no answer within 0.8 s'])
    await hungUp
  })

  it.each([307, 308])('sends the list again after a %i, and keeps the token', async (status) => {
    target.authHeader = 'Bearer made-up'
    const { asked, found } = await ask((response, { url }) => {
      if (url === '/moved') return answer(response, {} as Asked)
      response.writeHead(status, { location: '/moved' }).end('gone elsewhere')
    })

    expect(found).toEqual([HOLE])
    expect(asked.map((one) => [one.method, one.url, one.body, one.headers.authorization])).toEqual([
      ['POST', '/-/npm/v1/security/advisories/bulk', '{"vuln":["1.0.0"]}', 'Bearer made-up'],
      ['POST', '/moved', '{"vuln":["1.0.0"]}', 'Bearer made-up'],
    ])
  })

  it('says so when a redirect names no place to go to', async () => {
    const { found, messages } = await ask((response) => response.writeHead(307).end())

    expect(found).toBeUndefined()
    expect(messages).toEqual(['API returned HTTP 307'])
  })

  it('follows a redirect whose own answer is cut off', async () => {
    const { found } = await ask((response, asked) => {
      if (asked.url === '/moved') return answer(response, asked)
      response.writeHead(307, { location: '/moved', 'content-length': '500' })
      response.write('gone', () => response.socket?.destroy())
    })

    expect(found).toEqual([HOLE])
  })

  it('does not take the token to another origin', async () => {
    target.authHeader = 'Bearer made-up'
    const other = await serve(answer)
    const { found } = await ask((response) => {
      response.writeHead(307, { location: `${other.origin}/bulk` }).end()
    })

    expect(found).toEqual([HOLE])
    expect(other.asked[0]).toMatchObject({ method: 'POST', body: '{"vuln":["1.0.0"]}' })
    expect(other.asked[0].headers.authorization).toBeUndefined()
  })

  it.each([301, 302, 303])('does not follow a %i, which leaves out the list', async (status) => {
    const { asked, found, messages } = await ask((response) => {
      response.writeHead(status, { location: '/moved' }).end()
    })

    expect(found).toBeUndefined()
    expect(messages).toEqual([
      `API returned HTTP ${status}, a redirect that leaves out the list of packages`,
    ])
    expect(asked).toHaveLength(1)
  })

  it('stops following redirects that lead in a circle', async () => {
    const { asked, messages } = await ask((response) => {
      response.writeHead(307, { location: '/again' }).end()
    })

    expect(messages).toEqual(['too many redirects'])
    expect(asked).toHaveLength(21)
  })

  it('uses a connection again, and takes a new one when the server has closed it', async () => {
    const seen = new Map<Socket, number>()
    const server = await serve((response, { socket }) => {
      const before = seen.get(socket) ?? 0
      seen.set(socket, before + 1)
      // As a server does that closed the idle connection just as the request went out.
      if (before === 2) socket.destroy()
      else answer(response, { socket } as Asked)
    })
    target.origin = server.origin

    for (let run = 0; run < 3; run++) expect((await audit()).found).toEqual([HOLE])

    expect(seen.size).toBe(2)
  })

  it('leaves the request to `fetch` where a proxy is set: Node.js sets that up for it', async () => {
    const direct = vi.spyOn(globalThis, 'fetch')
    await ask(answer)
    expect(direct).not.toHaveBeenCalled()

    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9')
    const { found } = await ask(answer)

    expect(direct).toHaveBeenCalledOnce()
    expect(found).toEqual([HOLE])
    direct.mockRestore()
  })

  it('says so when `fetch` gets an answer that is not ok', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9')
    const { found, messages } = await ask((response) => response.writeHead(500).end('broken'))

    expect(found).toBeUndefined()
    expect(messages).toEqual(['API returned HTTP 500'])
  })

  it('keeps the status of an answer whose body cannot even be let go of', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9')
    const cancel = vi.fn(() => Promise.reject(new TypeError('terminated')))
    const direct = vi.spyOn(globalThis, 'fetch')
    direct.mockResolvedValueOnce({ ok: false, status: 500, body: { cancel } } as never)
    target.origin = 'http://127.0.0.1:9'

    expect(await audit()).toEqual({ found: undefined, messages: ['API returned HTTP 500'] })
    expect(cancel).toHaveBeenCalledOnce()
    direct.mockRestore()
  })

  it('gives up when the server closes every connection it is asked on', async () => {
    let closing = false
    const server = await serve((response, asked) => {
      if (closing) asked.socket.destroy()
      else answer(response, asked)
    })
    target.origin = server.origin
    await audit()
    closing = true

    expect(await audit()).toEqual({ found: undefined, messages: ['fetch failed'] })
    // The kept connection, then a new one, and no more.
    expect(server.asked).toHaveLength(3)
  })

  it('stops at the time limit when the connection that it asks again on stays silent', async () => {
    let asked = 0
    const server = await serve((response, one) => {
      asked++
      if (asked === 1) answer(response, one)
      else if (asked === 2) one.socket.destroy()
    })
    target.origin = server.origin
    await audit()

    expect(await audit()).toEqual({ found: undefined, messages: ['no answer within 0.4 s'] })
    expect(asked).toBe(3)
  })

  it('hangs up when the picker is done, and asks nothing more', async () => {
    let hungUp: Promise<unknown> | undefined
    const server = await serve((_response, { socket }) => {
      hungUp = new Promise((resolve) => socket.once('close', resolve))
    })
    target.origin = server.origin
    const controller = new VulnerabilityAuditController()
    controller.prefetch([{ name: 'vuln', version: '1.0.0' }])
    await vi.waitFor(() => expect(server.asked).toHaveLength(1))

    const from = Date.now()
    controller.stop()
    await hungUp
    const audit = await controller.getDeclaredAudit()
    // Well before the time limit, which is 400 ms here.
    expect(Date.now() - from).toBeLessThan(300)
    expect([...(audit?.failed ?? [])]).toEqual(['vuln@1.0.0'])

    controller.prefetch([{ name: 'vuln', version: '1.0.0' }])
    await controller.getDeclaredAudit()
    expect(server.asked).toHaveLength(1)
  })

  it('sends no token that no header can carry, and does not quote it', async () => {
    target.authHeader = 'Bearer made\nup'
    const { asked, messages } = await ask(answer)

    expect(asked).toHaveLength(0)
    expect(messages).toEqual([
      'its credentials in the npm config contain a line break or another character that cannot be sent',
    ])
  })

  it('takes a token that only ends in a line break, without the line break', async () => {
    target.authHeader = 'Bearer made-up\n'
    const { asked, found } = await ask(answer)

    expect(found).toEqual([HOLE])
    expect(asked[0].headers.authorization).toBe('Bearer made-up')
  })
})

/*
 * Node.js reads the proxy and the certificate settings when it starts, so these run the built CLI in
 * a process of its own.
 */
const [major, minor] = process.versions.node.split('.').map(Number)
// Older ones have no such setting.
const hasEnvProxy = major >= 24 || (major === 22 && minor >= 21)
const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const registryReply = (url: string, response: ServerResponse) => {
  response.setHeader('content-type', 'application/json')
  if (url.endsWith('/security/advisories/bulk')) return response.end(ANSWER)
  const manifest = { name: 'vuln', version: '1.0.0' }
  response.end(
    JSON.stringify({
      name: 'vuln',
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': manifest },
    })
  )
}

describe('the advisory request of the built CLI', () => {
  let project: Awaited<ReturnType<typeof createCliProject>>

  beforeAll(async () => {
    project = await createCliProject({})
  }, 120_000)

  afterAll(async () => {
    await project.close()
  })

  async function report(npmrc: string, env: Record<string, string>) {
    project.reset({ 'package.json': { name: 'p', dependencies: { vuln: '1.0.0' } } })
    project.write('.npmrc', npmrc)
    const run = await project.inup(['--json', '--minimum-release-age', '0'], { env })
    return { ...run, report: JSON.parse(run.stdout) }
  }

  const vulnerable = (json: any) => json.vulnerableWithoutUpdate?.map((one: any) => one.name)

  it.skipIf(!hasEnvProxy)('goes through the proxy that Node.js is told to use', async () => {
    const through: string[] = []
    const registry = await serve((response, { url }) => registryReply(url, response))
    const { port } = new URL(registry.origin)
    const proxy = createServer((incoming, response) => {
      const url = new URL(String(incoming.url))
      through.push(`${incoming.method} ${url.pathname}`)
      const onward = request(
        { port, path: url.pathname, method: incoming.method, headers: incoming.headers },
        (back) => {
          response.writeHead(back.statusCode as number, back.headers)
          back.pipe(response)
        }
      )
      incoming.pipe(onward)
    })
    proxy.on('connect', (incoming, client: Socket, head) => {
      through.push(`CONNECT ${incoming.url}`)
      const onward = connect(Number(port), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        onward.write(head)
        onward.pipe(client)
        client.pipe(onward)
      })
      client.on('error', () => onward.destroy())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    listening.push(async () => {
      proxy.closeAllConnections()
      await new Promise((resolve) => proxy.close(resolve))
    })

    const run = await report(`registry=${registry.origin}/\n`, {
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: address,
      http_proxy: address,
      NO_PROXY: '',
      no_proxy: '',
    })

    expect(vulnerable(run.report)).toEqual(['vuln'])
    // As before: the advisory request goes through it, the lookups of the packages don't.
    expect(through).toHaveLength(1)
    expect(through[0]).toMatch(/^(POST .*advisories\/bulk|CONNECT )/)
  })

  it('takes no proxy from the settings of npm, as before', async () => {
    const registry = await serve((response, { url }) => registryReply(url, response))
    const proxy = await serve((response) => response.writeHead(502).end())

    const run = await report(
      `registry=${registry.origin}/\nproxy=${proxy.origin}\nhttps-proxy=${proxy.origin}\n`,
      {
        NODE_USE_ENV_PROXY: '1',
        npm_config_proxy: proxy.origin,
        npm_config_https_proxy: proxy.origin,
      }
    )

    expect(vulnerable(run.report)).toEqual(['vuln'])
    expect(proxy.asked).toEqual([])
    expect(registry.asked.filter((one) => one.method === 'POST')).toHaveLength(1)
  })

  it.skipIf(!hasOpenssl)('trusts the certificates that Node.js is told to trust', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'inup-tls-'))
    const [key, cert] = [join(folder, 'key.pem'), join(folder, 'cert.pem')]
    execFileSync(
      'openssl',
      `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -keyout ${key} -out ${cert} -addext subjectAltName=DNS:localhost,IP:127.0.0.1`.split(
        ' '
      ),
      { stdio: 'ignore' }
    )
    const posted: string[] = []
    const server = createTlsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (incoming, response) => {
        const chunks: Buffer[] = []
        incoming.on('data', (chunk) => chunks.push(chunk))
        incoming.on('end', () => {
          const raw = Buffer.concat(chunks)
          if (incoming.method === 'POST') {
            posted.push(String(raw[0] === 0x1f ? gunzipSync(raw) : raw))
          }
          registryReply(String(incoming.url), response)
        })
      }
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    listening.push(async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      rmSync(folder, { recursive: true, force: true })
    })
    const npmrc = `registry=https://localhost:${(server.address() as AddressInfo).port}/\n`

    const trusted = await report(npmrc, { NODE_EXTRA_CA_CERTS: cert })

    expect(vulnerable(trusted.report)).toEqual(['vuln'])
    expect(posted).toEqual(['{"vuln":["1.0.0"]}'])
  })
})

/*
 * An answer that inup is done with must not keep the process alive. Only a process of its own shows
 * that: a connection that nobody reads stays open until the time limit for a silent one.
 */
describe('a run of the built CLI ends with its report', () => {
  let project: Awaited<ReturnType<typeof createCliProject>>

  beforeAll(async () => {
    project = await createCliProject({})
  }, 120_000)

  afterAll(async () => {
    await project.close()
  })

  const ADVISORIES = '/-/npm/v1/security/advisories/bulk'

  async function report(reply: Reply, env: Record<string, string> = {}) {
    const registry = await serve((response, asked) => {
      if (asked.method === 'POST') return reply(response, asked)
      response.setHeader('content-type', 'application/json')
      const versions = ['1.0.0', '2.0.0'].map((version) => [version, { name: 'vuln', version }])
      response.end(
        JSON.stringify({
          name: 'vuln',
          'dist-tags': { latest: '2.0.0' },
          versions: Object.fromEntries(versions),
        })
      )
    })
    project.reset({ 'package.json': { name: 'p', dependencies: { vuln: '1.0.0' } } })
    project.write('.npmrc', `registry=${registry.origin}/\n`)
    const run = await project.inup(['--json', '--minimum-release-age', '0'], { env })
    const posts = registry.asked.filter((one) => one.method === 'POST')
    return { ...run, report: JSON.parse(run.stdout), posts }
  }

  /** Headers and the start of a body whose rest never comes. */
  const stalls =
    (status: number, headers: Record<string, string> = {}): Reply =>
    (response) => {
      response.writeHead(status, headers)
      response.write('{"error":')
    }
  const says =
    (status: number, body = '', headers: Record<string, string> = {}): Reply =>
    (response) => {
      response.writeHead(status, headers).end(body)
    }

  /** A server that leaves HTTP, and the connection open. */
  const switches: Reply = (_response, { socket }) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
    )
  }

  // With a proxy variable set the request is `fetch`; without `NODE_USE_ENV_PROXY` it goes direct.
  const transports = [
    ['node:http', {}],
    ['fetch', { HTTP_PROXY: 'http://127.0.0.1:9' }],
  ] as const

  describe.each(transports)('over %s', (_transport, env) => {
    it.each([
      ['401', says(401, '{"error":"log in"}')],
      ['403', says(403, 'no')],
      ['an empty 404', says(404)],
      ['500', says(500, '{}')],
      ['500 whose body stops', stalls(500)],
      ['a large 500', says(500, 'x'.repeat(5_000_000))],
      ['302, which is not followed', says(302, 'moved', { location: '/moved' })],
      ['302 whose body stops', stalls(302, { location: '/moved' })],
      ['307 with no place to go', says(307, 'moved')],
      ['307 to an unusable address', says(307, 'moved', { location: 'file:///etc' })],
      ['200 that is no JSON', says(200, '<html>')],
      ['200 of another shape', says(200, '[]')],
      ['101 with an upgrade', switches],
      ['101 without one', says(101)],
      ['401 whose body stops', stalls(401)],
      ['an upgrade that says 200', says(200, '', { upgrade: 'websocket', connection: 'upgrade' })],
    ])(
      'after %s',
      async (_what, reply) => {
        const run = await report(reply, env)

        expect(run.report.unaudited.map((one: any) => one.packages)).toEqual([['vuln']])
        expect(run.report.outdated[0].auditFailed).toBe(true)
        expect(run.lingered).toBeLessThan(2000)
      },
      60_000
    )

    it('after a connection that is lost once, and then has the advisories', async () => {
      let lost = false
      const run = await report((response, asked) => {
        if (lost) return answer(response, asked)
        lost = true
        asked.socket.destroy()
      }, env)

      expect(run.report.unaudited).toEqual([])
      expect(run.report.outdated[0].vulnerability.advisories).toHaveLength(1)
      expect(run.posts[1].body).toBe(run.posts[0].body)
      expect(run.lingered).toBeLessThan(2000)
    }, 60_000)

    it('after a redirect whose own body stops', async () => {
      const run = await report((response, asked) => {
        if (asked.url === ADVISORIES) return stalls(307, { location: '/moved' })(response, asked)
        answer(response, asked)
      }, env)

      expect(run.report.outdated[0].vulnerability.advisories).toHaveLength(1)
      expect(run.lingered).toBeLessThan(2000)
    }, 60_000)

    it('after a connection that is reset while the answer comes, and does not ask again', async () => {
      let answered = false
      const run = await report((response, asked) => {
        if (!answered) {
          answered = true
          return answer(response, asked)
        }
        response.writeHead(200, { 'content-length': '500' })
        response.write('{', () => setTimeout(() => asked.socket.resetAndDestroy(), 50))
      }, env)

      expect(run.posts).toHaveLength(2)
      expect(run.report.outdated[0].vulnerability.fixUnknown).toBe(true)
      expect(run.lingered).toBeLessThan(2000)
    }, 60_000)
  })
})
