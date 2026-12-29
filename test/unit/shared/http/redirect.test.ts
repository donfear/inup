import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  followRedirect,
  httpRequestFollowing,
  MAX_REDIRECTS,
} from '../../../../src/shared/http/redirect'

const HEADERS = { accept: 'application/json', authorization: 'Bearer made-up' }

describe('followRedirect', () => {
  const follow = (from: string, location: string) =>
    followRedirect(new URL(from), location, HEADERS)

  it.each([
    ['another path', 'https://npm.example.com/a', '/b/c?d=1', 'https://npm.example.com/b/c?d=1'],
    ['a relative one', 'https://npm.example.com/a/x', 'y', 'https://npm.example.com/a/y'],
    [
      'the same origin written out',
      'http://localhost:4873/a',
      'http://localhost:4873/b',
      'http://localhost:4873/b',
    ],
    [
      'from http to https of the same host',
      'http://npm.example.com/a',
      'https://npm.example.com/a',
      'https://npm.example.com/a',
    ],
  ])('keeps the token for %s', (_, from, location, expected) => {
    const next = follow(from, location)
    expect(next.url.href).toBe(expected)
    expect(next.headers).toEqual(HEADERS)
  })

  it.each([
    ['another host', 'https://npm.example.com/a', 'https://cdn.example.com/a'],
    ['another port', 'http://127.0.0.1:4873/a', 'http://127.0.0.1:4874/a'],
    ['from https to http', 'https://npm.example.com/a', 'http://npm.example.com/a'],
    ['https on a port of its own', 'http://npm.example.com/a', 'https://npm.example.com:8443/a'],
    [
      'from http on a port of its own',
      'http://npm.example.com:8080/a',
      'https://npm.example.com/a',
    ],
    ['another host over https', 'http://npm.example.com/a', 'https://cdn.example.com/a'],
  ])('drops the token for %s', (_, from, location) => {
    expect(follow(from, location).headers).toEqual({ accept: 'application/json' })
  })

  it('takes no login from the address', () => {
    const next = follow('https://npm.example.com/a', 'https://user:secret@cdn.example.com/a')
    expect(next.url.href).toBe('https://cdn.example.com/a')
  })

  it.each(['file:///s3cret', 'http://[s3cret'])('refuses %s without quoting it', (location) => {
    expect(() => follow('https://npm.example.com/a', location)).toThrow(
      /^redirected to an unusable address$/
    )
  })
})

describe('httpRequestFollowing', () => {
  let server: Server
  let origin = ''
  const seen: { path: string; headers: IncomingHttpHeaders }[] = []

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url ?? ''
      seen.push({ path, headers: request.headers })
      const hop = /^\/hop\/(\d+)$/.exec(path)
      if (path === '/nowhere') response.writeHead(302).end()
      else if (path === '/loop') response.writeHead(301, { location: '/loop' }).end('gone')
      else if (hop && Number(hop[1]) > 0) {
        response.writeHead(307, { location: `/hop/${Number(hop[1]) - 1}` }).end()
      } else response.writeHead(200).end('here')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    seen.length = 0
  })

  const get = (path: string) =>
    httpRequestFollowing(origin, { path, headers: HEADERS, silenceTimeoutMs: 5000 })

  it(`follows up to ${MAX_REDIRECTS} redirects`, async () => {
    const response = await get(`/hop/${MAX_REDIRECTS}`)
    expect(response.statusCode).toBe(200)
    await response.body.dump()
    expect(seen).toHaveLength(MAX_REDIRECTS + 1)
    expect(seen.at(-1)?.headers.authorization).toBe('Bearer made-up')
  })

  it('gives up after more', async () => {
    await expect(get('/loop')).rejects.toThrow('too many redirects')
    expect(seen).toHaveLength(MAX_REDIRECTS + 1)
  })

  it('returns a redirect that names no address as it is', async () => {
    const response = await get('/nowhere')
    expect(response.statusCode).toBe(302)
    await response.body.dump()
  })
})
