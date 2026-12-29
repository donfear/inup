import http, { createServer, type IncomingHttpHeaders } from 'node:http'
import https from 'node:https'
import { type AddressInfo, Socket } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { vi } from 'vitest'

export interface RecordedRequest {
  method: string
  /** The host the request was made for, whatever machine answered it. */
  host: string
  path: string
  headers: IncomingHttpHeaders
  body: string
}

/** What a registry says instead of the usual answer, without a body. */
export interface Answer {
  status: number
  headers?: Record<string, string>
}

/** `url` is the path as it was sent. */
export type Answering = (request: {
  method: string
  host: string
  url: string
}) => Answer | undefined

/** Where a request was really headed, for the server that gets all of them. redirect-requests.cjs sets it, too. */
const ORIGIN_HEADER = 'x-test-origin'

/**
 * Every registry there is, on one local server: each HTTP request of the code under test ends up
 * there and is written down, so a test can use real addresses, registry.npmjs.org included.
 *
 * A connection to anywhere else is refused and lands in `escaped`, which has to stay empty.
 */
export async function recordRegistries() {
  const requests: RecordedRequest[] = []
  const escaped: string[] = []
  let answering: Answering | undefined

  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const { [ORIGIN_HEADER]: origin, ...headers } = request.headers
      const raw = Buffer.concat(chunks)
      requests.push({
        method: String(request.method),
        host: new URL(String(origin)).host,
        path: decodeURIComponent(String(request.url)),
        headers,
        body: (headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString(),
      })
      const host = new URL(String(origin)).host
      const method = String(request.method)
      const answer = answering?.({ method, host, url: String(request.url) })
      if (answer) {
        response.writeHead(answer.status, answer.headers)
        response.end()
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        request.method === 'POST'
          ? '{}'
          : '{"dist-tags":{"latest":"2.0.0"},"versions":{"1.0.0":{},"2.0.0":{}}}'
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const { request, Agent } = http
  const agent = new Agent({ keepAlive: true })
  const redirected = (protocol: string) =>
    ((options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
      request(
        {
          ...options,
          protocol: 'http:',
          hostname: '127.0.0.1',
          port,
          agent,
          headers: {
            ...(options.headers as Record<string, string>),
            [ORIGIN_HEADER]: `${protocol}//${options.hostname}:${options.port ?? ''}`,
          },
        },
        callback
      )) as typeof http.request
  const realFetch = globalThis.fetch
  const realConnect = Socket.prototype.connect

  /** Start catching. `vi.restoreAllMocks` and `vi.unstubAllGlobals` end it. */
  const install = () => {
    vi.spyOn(http, 'request').mockImplementation(redirected('http:'))
    vi.spyOn(https, 'request').mockImplementation(redirected('https:'))
    vi.stubGlobal('fetch', (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(input)
      return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), [ORIGIN_HEADER]: url.origin },
      })
    })
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      // node:http hands over its arguments as one normalized list.
      const [options] = args.flat() as [{ host?: string; port?: number | string }]
      if (Number(options.port) === port) return Reflect.apply(realConnect, this, args)
      escaped.push(`${options.host}:${options.port}`)
      return this.destroy(new Error('a test may not leave this machine'))
    } as typeof realConnect)
  }

  return {
    /** For a process of its own, see redirect-requests.cjs. */
    port,
    requests,
    escaped,
    install,
    /** From now on; without an argument, as usual again. */
    answerWith: (next?: Answering) => {
      answering = next
    },
    close: async () => {
      agent.destroy()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
