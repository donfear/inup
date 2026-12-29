import { promisify } from 'node:util'
import { brotliDecompress, gunzip, inflate, inflateRaw } from 'node:zlib'
import { httpRequest } from './http-request'

const unzip = promisify(gunzip)
const unbrotli = promisify(brotliDecompress)
const unwrap = promisify(inflate)
const unwrapRaw = promisify(inflateRaw)

const DECODERS: Record<string, (raw: Buffer) => Promise<Buffer>> = {
  gzip: (raw) => unzip(raw),
  'x-gzip': (raw) => unzip(raw),
  br: (raw) => unbrotli(raw),
  // Some servers leave out the zlib header, and `fetch` takes that too.
  deflate: (raw) => unwrap(raw).catch(() => unwrapRaw(raw)),
}

/** As `fetch` unpacks an answer: each coding of the list, the last one first. */
async function decompress(raw: Buffer, encoding = ''): Promise<Buffer> {
  let body = raw
  for (const coding of encoding.split(',').reverse()) {
    const decode = DECODERS[coding.trim().toLowerCase()]
    if (decode) body = await decode(body)
  }
  return body
}

/** As much of a `fetch` response as a POST is read for. */
export interface PostResponse {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  body: { cancel(): Promise<void> } | null
  json(): Promise<unknown>
}

export interface PostOptions {
  headers: Record<string, string>
  body: string
  signal: AbortSignal
  /** For an answer that stops coming. Whoever asks sets the limit on the whole of it by `signal`. */
  silenceTimeoutMs: number
}

/** Node.js applies these to `fetch`, when it is told to, and not to a client of `node:http`. */
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']

/**
 * A POST that answers as `fetch` does, and fails with its words. It goes over `node:http`, like the
 * registry lookups: loading `fetch` takes as much work as a fifth of a small report. With a proxy
 * set it is `fetch` all the same. A redirect is returned, not followed.
 */
export async function post(url: URL, options: PostOptions): Promise<PostResponse> {
  const { headers, body, signal, silenceTimeoutMs } = options
  if (PROXY_VARIABLES.some((name) => process.env[name])) {
    return fetch(url.href, { method: 'POST', headers, body, signal, redirect: 'manual' })
  }

  /** An abort is told as itself: cut off half way, `node:http` calls it a lost connection. */
  const failure = (message: string, cause: unknown) =>
    signal.aborted ? signal.reason : new TypeError(message, { cause })

  const response = await httpRequest(url.origin, {
    method: 'POST',
    path: `${url.pathname}${url.search}`,
    headers: { ...headers, 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'node' },
    body,
    signal,
    silenceTimeoutMs,
  }).catch((error) => {
    throw failure('fetch failed', error)
  })

  const { statusCode: status, headers: received } = response
  const read = async () => {
    const chunks: Buffer[] = []
    for await (const chunk of response.body) chunks.push(chunk)
    return decompress(Buffer.concat(chunks), received['content-encoding'])
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => {
        const value = received[name]
        return value === undefined ? null : String(value)
      },
    },
    // Nothing is made of it, so it doesn't matter whether all of it came.
    body: { cancel: () => response.body.dump().catch(() => {}) },
    json: async () => {
      const raw = await read().catch((error) => {
        throw failure('terminated', error)
      })
      // As `fetch` reads it: without a byte order mark.
      return JSON.parse(new TextDecoder().decode(raw))
    },
  }
}
