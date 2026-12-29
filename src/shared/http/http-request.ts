import { once } from 'node:events'
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import https from 'node:https'
import { POOL_CONNECTIONS } from '../config/constants'

/**
 * Minimal GET and POST client on Node's built-in `http`/`https` modules: the TypeScript
 * registry transport, used whenever the native one is not.
 *
 * - One keep-alive agent per protocol, capped at the adaptive controller's
 *   ceiling so it is never silently throttled below its chosen limit.
 * - The body is streamed raw: no automatic decompression, so the controller
 *   can account compressed bytes and the decoder gets the original encoding.
 * - A silence timeout catches stalled connections (they would otherwise be
 *   invisible to the completion-based controller): no headers for that long, or
 *   nothing more of the body. A body that keeps coming has no time limit,
 *   because large packuments legitimately stream slowly on slow links.
 */

export interface HttpResponseBody extends AsyncIterable<Buffer> {
  /** Discard the rest of the body so the connection can be reused. */
  dump(): Promise<void>
  /** Give up on the body and its connection: for one that is not worth downloading. */
  destroy(): void
}

export interface HttpResponse {
  statusCode: number
  headers: IncomingHttpHeaders
  body: HttpResponseBody
}

export interface HttpRequestOptions {
  method?: 'GET' | 'POST'
  /** What a POST sends. */
  body?: string
  /** Path including query, e.g. `/@scope%2Fname`. */
  path: string
  headers: Record<string, string>
  /** Time allowed until response headers arrive (connect included), then between body chunks. */
  silenceTimeoutMs: number
  signal?: AbortSignal
}

/** Rejection reason for a stalled request; classified as a transient network error. */
export class SilenceTimeoutError extends Error {
  override readonly name = 'SilenceTimeoutError'
}

const pool = (maxSockets: number) => ({
  'http:': new http.Agent({ keepAlive: true, maxSockets, scheduling: 'lifo' }),
  'https:': new https.Agent({ keepAlive: true, maxSockets, scheduling: 'lifo' }),
})

// A POST doesn't wait behind the lookups for a connection: its time limit would run meanwhile.
const agents = { GET: pool(POOL_CONNECTIONS), POST: pool(Number.POSITIVE_INFINITY) }

function bodyOf(response: IncomingMessage): HttpResponseBody {
  return {
    [Symbol.asyncIterator]: () => response[Symbol.asyncIterator](),
    dump: async () => {
      if (response.readableEnded) return
      const ended = once(response, 'end')
      response.resume()
      await ended
    },
    destroy: () => {
      response.destroy()
    },
  }
}

export function httpRequest(origin: string, options: HttpRequestOptions): Promise<HttpResponse> {
  const url = new URL(origin)
  const protocol = url.protocol === 'http:' ? 'http:' : 'https:'
  const client = protocol === 'http:' ? http : https
  const { method = 'GET' } = options

  return new Promise((resolve, reject) => {
    const request = client.request(
      {
        protocol,
        // URL keeps IPv6 literals bracketed; the socket layer wants them bare.
        hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
        port: url.port || undefined,
        path: options.path,
        method,
        headers: options.headers,
        agent: agents[method][protocol],
        signal: options.signal,
      },
      (response) => {
        clearTimeout(timer)
        // The socket's own idle timer; Node takes it off when the response is complete.
        request.setTimeout(options.silenceTimeoutMs, () => {
          response.destroy(
            new SilenceTimeoutError(`the response stopped for ${options.silenceTimeoutMs} ms`)
          )
        })
        resolve({
          // Always set on a client response.
          statusCode: response.statusCode as number,
          headers: response.headers,
          body: bodyOf(response),
        })
      }
    )
    const timer = setTimeout(() => {
      request.destroy(
        new SilenceTimeoutError(`no response headers within ${options.silenceTimeoutMs} ms`)
      )
    }, options.silenceTimeoutMs)
    request.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      // The server closed a kept connection as the request went out. A POST here only asks, so it is
      // asked again. The lookups have retries of their own.
      if (method === 'POST' && request.reusedSocket && error.code === 'ECONNRESET') {
        resolve(httpRequest(origin, options))
      } else reject(error)
    })
    // Every request closes, however it ends, and not every end is an `error` or a `response`: a
    // `101 Switching Protocols` answer is neither. After one of those two this changes nothing.
    request.on('close', () => {
      clearTimeout(timer)
      reject(new Error('the connection closed without an answer'))
    })
    request.end(options.body)
  })
}
