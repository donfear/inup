import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import https from 'node:https'
import { promisify } from 'node:util'
import { brotliDecompress, gunzip, inflate, inflateRaw } from 'node:zlib'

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

/** A finished answer, as much of a `fetch` response as is read: nothing of it is left open. */
export interface PostResponse {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  /** The body of an answer that is `ok`. No other body is read. */
  json(): Promise<unknown>
}

export interface PostOptions {
  headers: Record<string, string>
  body: string
  /** Ends the request wherever it is. Every time limit is set by it. */
  signal: AbortSignal
  /** Called when an answer that is `ok` has begun, before its body is waited for. */
  onBody?: () => void
}

/** Node.js applies these to `fetch`, when it is told to, and not to a client of `node:http`. */
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']

const agents = {
  'http:': new http.Agent({ keepAlive: true }),
  'https:': new https.Agent({ keepAlive: true }),
}

const isOk = (status: number) => status >= 200 && status < 300

/** The body as `fetch` reads it: without a byte order mark. */
const answerOf = (
  status: number,
  headers: PostResponse['headers'],
  body: ArrayBuffer | Buffer
): PostResponse => ({
  status,
  ok: isOk(status),
  headers,
  json: async () => JSON.parse(new TextDecoder().decode(body)),
})

interface Received {
  status: number
  headers: IncomingHttpHeaders
  /** As it came, still packed. Empty unless the status is ok. */
  body: Buffer
}

/**
 * One request over `node:http`, from its start to the last byte that is wanted of its answer. It is
 * the only one that holds the request: every way to the end goes through `end`, which takes effect
 * once, and a request whose answer was not read to its end is destroyed with its connection. So
 * nothing is left that would keep Node.js running.
 */
function send(url: URL, options: PostOptions): Promise<Received> {
  const { headers, body, signal, onBody } = options
  const protocol = url.protocol === 'http:' ? 'http:' : 'https:'

  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)

    // As options, not as the URL: what stands in front of `request` in a process reads those.
    const request = (protocol === 'http:' ? http : https).request({
      protocol,
      // URL keeps IPv6 literals bracketed; the socket layer wants them bare.
      hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      agent: agents[protocol],
      headers: { ...headers, 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'node' },
    })
    let response: IncomingMessage | undefined
    let ended = false
    const end = (settle: () => void) => {
      if (ended) return
      ended = true
      signal.removeEventListener('abort', abort)
      if (!response?.readableEnded) request.destroy()
      settle()
    }
    const abort = () => end(() => reject(signal.reason))
    const fail = (cause?: unknown) => {
      const message = response ? 'terminated' : 'fetch failed'
      end(() => reject(new TypeError(message, { cause })))
    }
    signal.addEventListener('abort', abort, { once: true })

    request.on('response', (answer) => {
      response = answer
      const status = answer.statusCode as number
      const chunks: Buffer[] = []
      const done = () =>
        end(() => resolve({ status, headers: answer.headers, body: Buffer.concat(chunks) }))
      // Nothing is made of another answer's body, so none of it is waited for.
      if (!isOk(status)) return done()

      onBody?.()
      answer.on('data', (chunk) => chunks.push(chunk))
      answer.on('end', done)
      answer.on('error', fail)
    })
    request.on('error', (error: NodeJS.ErrnoException) => {
      // The server closed a kept connection as the request went out. It only asks, so it is asked
      // again. Once an answer has begun, a lost connection is that answer's to report.
      if (!response && request.reusedSocket && error.code === 'ECONNRESET') {
        end(() => resolve(send(url, options)))
      } else fail(error)
    })
    // Every request closes, however it ends: a `101 Switching Protocols` answer only does that.
    request.on('close', () => {
      if (!response) fail()
    })
    request.end(body)
  })
}

async function postWithFetch(url: URL, options: PostOptions): Promise<PostResponse> {
  const { headers, body, signal, onBody } = options
  const answer = await fetch(url.href, {
    method: 'POST',
    headers,
    body,
    signal,
    redirect: 'manual',
  })
  if (!answer.ok) {
    await answer.body?.cancel().catch(() => {})
    return answerOf(answer.status, answer.headers, new ArrayBuffer(0))
  }
  onBody?.()
  return answerOf(answer.status, answer.headers, await answer.arrayBuffer())
}

/**
 * A POST that answers as `fetch` does, and fails with its words. It goes over `node:http`: loading
 * `fetch` takes as much work as a fifth of a small report. With a proxy set it is `fetch` all the
 * same. A redirect is returned, not followed. The answer is complete when it is returned.
 */
export async function post(url: URL, options: PostOptions): Promise<PostResponse> {
  if (PROXY_VARIABLES.some((name) => process.env[name])) return postWithFetch(url, options)

  const { status, headers, body } = await send(url, options)
  // Another answer's body was not read, whatever the headers say it is packed in.
  const plain = isOk(status)
    ? await decompress(body, headers['content-encoding']).catch((cause) => {
        throw new TypeError('terminated', { cause })
      })
    : body
  const get = (name: string) => {
    const value = headers[name]
    return value === undefined ? null : String(value)
  }
  return answerOf(status, { get }, plain)
}
