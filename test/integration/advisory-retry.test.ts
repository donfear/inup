import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * An advisory request whose connection is lost is sent once more, in every kind of run: against a
 * real registry on this machine, which cuts the connection of the requests that a test names.
 */

// The request as it is shipped.
vi.unmock('../../src/shared/http/post')

import { runCli } from '../../src/cli'
import { setEtagCacheRoot } from '../../src/shared/http/etag-store'
import { useNpmConfigFrom } from '../../src/shared/registry/registry-config'
import { advisoryEndpoint, type Hole } from '../helpers/advisory-endpoint'
import { installFakeStdin } from '../helpers/fake-stdin'
import { captureStdout } from '../helpers/terminal-capture'

// The declared version of `vuln` has a hole, and so has the one with the `latest` tag. 2.0.0 is
// above the tag and has none, which only a second request can tell.
const HOLES: Record<string, Hole[]> = {
  vuln: [{ ghsa: 'GHSA-1', severity: 'high', ranges: { 1: '<1.2.0', 2: '>=3.0.0' } }],
}
const VERSIONS: Record<string, { latest: string; all: string[] }> = {
  vuln: { latest: '1.1.0', all: ['1.0.0', '1.1.0', '2.0.0', '3.0.0'] },
  other: { latest: '2.0.0', all: ['1.0.0', '1.5.0', '2.0.0'] },
}

/** What becomes of the nth advisory request of a registry, from 1. `usual` answers it. */
type Fate = (
  n: number,
  request: { usual: () => void; response: ServerResponse; socket: Socket }
) => void

const drop = (socket: Socket) => socket.destroy()
/** Cuts the connection of these requests, and answers the others. */
const dropping =
  (...cut: number[]): Fate =>
  (n, { usual, socket }) =>
    cut.includes(n) ? drop(socket) : usual()

async function registry() {
  const state = { fate: dropping() }
  const posts: Record<string, string[]>[] = []
  const endpoint = advisoryEndpoint(HOLES)
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk) => chunks.push(chunk))
    incoming.on('end', async () => {
      if (incoming.method === 'POST') {
        const body = String(Buffer.concat(chunks))
        posts.push(JSON.parse(body))
        const answer = await (await endpoint.fetch('', { body })).text()
        // Each request on a connection of its own, as the first one of a run is: a kept one that
        // is lost is already asked again by the transport.
        const usual = () => response.writeHead(200, { connection: 'close' }).end(answer)
        state.fate(posts.length, { usual, response, socket: incoming.socket })
        return
      }
      const name = String(incoming.url).split('/').at(-1) as string
      const found = VERSIONS[name]
      if (!found) return void response.writeHead(404).end('{}')
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: found.latest },
          versions: Object.fromEntries(found.all.map((version) => [version, { name, version }])),
        })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    posts,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

let npm: Awaited<ReturnType<typeof registry>>
let dir: string
let cache: string
const originalExitCode = process.exitCode

const write = (path: string, content: unknown) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content))
}
const depend = (dependencies: Record<string, string>) =>
  write('package.json', { name: 'p', dependencies })

beforeEach(async () => {
  npm = await registry()
  dir = mkdtempSync(join(tmpdir(), 'inup-retry-'))
  cache = mkdtempSync(join(tmpdir(), 'inup-retry-cache-'))
  setEtagCacheRoot(cache)
  write('.npmrc', `registry=${npm.url}\n`)
  // Read again: inup keeps the config of a folder for as long as the process lives.
  useNpmConfigFrom(tmpdir())
  // What --apply installs with: a real npm would ask this registry for what it doesn't have.
  write('bin/npm', '#!/bin/sh\nexit 0\n')
  write('bin/npm.cmd', '@exit /b 0\r\n')
  chmodSync(join(dir, 'bin/npm'), 0o755)
  vi.stubEnv('PATH', `${join(dir, 'bin')}${delimiter}${process.env.PATH}`)
  // What the computer that runs this has set must not send these requests elsewhere.
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    vi.stubEnv(name, undefined as unknown as string)
  }
  write('package-lock.json', '{}\n')
  depend({ vuln: '1.0.0' })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.exitCode = originalExitCode
  setEtagCacheRoot(null)
  await npm.close()
  rmSync(dir, { recursive: true, force: true })
  rmSync(cache, { recursive: true, force: true })
})

const OPTIONS = { exclude: '', maxDepth: '10', native: false, packages: [], minimumReleaseAge: '0' }

async function run(options: Record<string, unknown> = { json: true }) {
  let printed = ''
  let warned = ''
  vi.spyOn(console, 'log').mockImplementation((text) => {
    printed += `${stripVTControlCharacters(String(text))}\n`
  })
  const note = (text: unknown) => {
    warned += `${stripVTControlCharacters(String(text))}\n`
  }
  vi.spyOn(console, 'error').mockImplementation(note)
  vi.spyOn(console, 'warn').mockImplementation(note)
  const from = npm.posts.length
  process.exitCode = undefined
  await runCli({ dir, ...OPTIONS, ...options } as never)
  return { printed, warned, posts: npm.posts.slice(from), exitCode: process.exitCode }
}

const NOT_CHECKED = 'vulnerabilities could not be checked'

const KINDS = [
  ['--json', { json: true }],
  ['--agent', { agent: true }],
  ['--check', { check: true }],
  ['--apply', { apply: true, json: true }],
] as const

describe.each(KINDS)('%s', (_name, options) => {
  /** The run that no connection is lost in, over the same files. */
  async function healthy() {
    const usual = await run(options)
    depend({ vuln: '1.0.0' })
    setEtagCacheRoot(null)
    setEtagCacheRoot(cache)
    rmSync(cache, { recursive: true, force: true })
    mkdirSync(cache)
    return usual
  }

  it('sends the first advisory request once more, and reports as if nothing had been', async () => {
    const usual = await healthy()
    const before = npm.posts.length
    npm.state.fate = dropping(before + 1)

    const retried = await run(options)

    expect(retried.warned).toBe(usual.warned)
    expect(retried.printed).toBe(usual.printed)
    expect(retried.exitCode).toBe(usual.exitCode)
    expect(retried.posts).toHaveLength(usual.posts.length + 1)
    expect(retried.posts[1]).toEqual(retried.posts[0])
  })

  it('says that it could not check when the connection is lost twice', async () => {
    npm.state.fate = dropping(1, 2)

    const lost = await run(options)

    expect(lost.warned).toContain(`${NOT_CHECKED} at ${npm.url.slice(0, -1)} — fetch failed`)
    expect(lost.posts).toHaveLength(2)
  })
})

describe('an advisory request', () => {
  it.each([502, 503, 504])('is sent once more after HTTP %i', async (status) => {
    npm.state.fate = (n, { usual, response }) =>
      n === 1 ? void response.writeHead(status).end('broken') : usual()

    const { warned, printed } = await run()

    expect(warned).not.toContain(NOT_CHECKED)
    expect(JSON.parse(printed).outdated[0].vulnerability.advisories).toHaveLength(1)
  })

  it.each([401, 403, 404, 429])('is not sent again after HTTP %i', async (status) => {
    npm.state.fate = (_n, { response }) => void response.writeHead(status).end('no')

    const { warned, posts } = await run()

    expect(warned).toContain(`— API returned HTTP ${status}.`)
    expect(posts).toHaveLength(1)
  })

  // A registry or a proxy packs its refusal like any answer, though none of it is read.
  it.each([401, 404, 502])('gives the status of a packed HTTP %i', async (status) => {
    npm.state.fate = (_n, { response }) => {
      response.writeHead(status, { 'content-encoding': 'gzip' })
      response.end(gzipSync('no'))
    }

    const { warned, posts } = await run()

    expect(warned).toContain(`— API returned HTTP ${status}.`)
    expect(posts).toHaveLength(status === 502 ? 2 : 1)
  })

  it('for another version of the same package is sent once more by itself', async () => {
    write('package.json', { name: 'root', workspaces: ['packages/*'] })
    write('packages/a/package.json', { name: 'a', dependencies: { vuln: '1.0.0' } })
    write('packages/b/package.json', { name: 'b', dependencies: { vuln: '3.0.0' } })
    // The two that go out together, one for each version.
    npm.state.fate = dropping(1, 2)

    const { warned, printed, posts } = await run()

    expect(warned).not.toContain(NOT_CHECKED)
    expect(JSON.parse(printed).summary).toMatchObject({ vulnerable: 2, auditFailed: 0 })
    expect(
      posts
        .slice(0, 4)
        .map((body) => body.vuln[0])
        .sort()
    ).toEqual(['1.0.0', '1.0.0', '3.0.0', '3.0.0'])
  })

  it('that was sent ahead of the run is sent once more there, and not again after', async () => {
    const first = await run()
    expect(first.posts.length).toBeGreaterThan(1)
    const before = npm.posts.length
    // The one that the run before remembered: it goes out with the first, and asks about more.
    const ahead = JSON.stringify(first.posts.at(-1))
    let cut = 0
    npm.state.fate = (_n, { usual, socket }) =>
      JSON.stringify(npm.posts.at(-1)) === ahead && cut++ === 0 ? drop(socket) : usual()

    const second = await run()

    expect(second.printed).toBe(first.printed)
    expect(second.warned).toBe(first.warned)
    expect(npm.posts.length - before).toBe(first.posts.length + 1)
  })

  it('that no registry answers waits half a second more, and no longer', async () => {
    npm.state.fate = (_n, { socket }) => drop(socket)

    const from = Date.now()
    const { posts } = await run()
    const took = Date.now() - from

    expect(posts).toHaveLength(2)
    expect(took).toBeGreaterThan(450)
    expect(took).toBeLessThan(5000)
  })
})

describe('the picker', () => {
  const rows = async (until: (screen: string) => boolean) => {
    let screen = ''
    const stdin = installFakeStdin()
    const stdout = captureStdout({ columns: 120, rows: 30, isTTY: true })
    vi.mocked(process.stdout.write).mockImplementation(((chunk: unknown) => {
      screen += stripVTControlCharacters(String(chunk))
      return true
    }) as typeof process.stdout.write)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ version: '0.0.1' })))
    vi.stubEnv('CI', '')
    const done = runCli({ dir, ...OPTIONS } as never)
    try {
      await vi.waitFor(() => expect(until(screen)).toBe(true), { timeout: 10_000, interval: 10 })
    } finally {
      await stdin.sendKeys('q')
      await done
      stdout.restore()
      stdin.restore()
      vi.unstubAllGlobals()
    }
    return screen
  }

  it('has its badge when the first connection is lost', async () => {
    npm.state.fate = dropping(1)

    const screen = await rows((shown) => shown.includes('[HIGH]'))

    expect(screen).toContain('[HIGH]')
    expect(npm.posts[1]).toEqual(npm.posts[0])
  })

  // The rows ask again for what the first question could not tell them: that is their second time.
  it('asks a registry that stays away three times for a row, not four', async () => {
    npm.state.fate = (_n, { socket }) => drop(socket)

    await rows((shown) => shown.includes('vuln') && npm.posts.length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 800))

    expect(npm.posts).toHaveLength(3)
  })

  it('leaves at once, and asks nothing more, when it is closed during the wait', async () => {
    npm.state.fate = (_n, { socket }) => drop(socket)

    let closed = 0
    await rows((shown) => {
      if (!shown.includes('vuln') || npm.posts.length < 1) return false
      closed = Date.now()
      return true
    })

    expect(Date.now() - closed).toBeLessThan(400)
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(npm.posts).toHaveLength(1)
  })
})
