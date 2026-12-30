import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The second advisory request, about the installed and the offered versions of the vulnerable
 * packages, goes out together with the first one when a run before this one had to ask it. What a
 * run reports must not depend on that: every case here is compared with a run that remembers nothing.
 */

// The request as it is shipped, against a real server, with time limits that a test can sit out.
vi.unmock('../../src/shared/http/post')

const TIMEOUT = vi.hoisted(() => 1500)
vi.mock('../../src/shared/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/config')>()),
  AUDIT_TIMEOUT_MS: TIMEOUT,
  AUDIT_BODY_TIMEOUT_MS: TIMEOUT,
}))

import { runCli } from '../../src/cli'
import { KnownAdvisories } from '../../src/features/audit'
import { setEtagCacheRoot } from '../../src/shared/http/etag-store'
import { useNpmConfigFrom } from '../../src/shared/registry/registry-config'
import { advisoryEndpoint, type Hole } from '../helpers/advisory-endpoint'

const HOLES: Record<string, Hole[]> = {
  // A hole in the declared version and in the `latest` one: 2.0.0, above the tag, has none.
  vuln: [{ ghsa: 'GHSA-1', severity: 'high', ranges: { 1: '<1.2.0', 2: '>=3.0.0' } }],
  other: [{ ghsa: 'GHSA-2', severity: 'low', ranges: { 3: '<1.1.0' } }],
}

type Bodies = Record<string, string[]>

/** An npm registry on this machine, which can be told what to do with each request. */
async function registry() {
  const state = {
    versions: {
      vuln: ['1.0.0', '1.1.0', '2.0.0', '3.0.0'],
      other: ['1.0.0', '1.1.0'],
      clean: ['1.0.0'],
    } as Record<string, string[]>,
    latest: { vuln: '1.1.0', other: '1.1.0', clean: '1.0.0' } as Record<string, string>,
    holes: HOLES,
    looksAt: (versions: string[]) => versions,
    /**
     * The status for an advisory request, 200, or 0: no answer. 'reset' cuts the connection while
     * the answer comes: before any of it, inup would ask again by itself.
     */
    status: (_body: Bodies): number | 'reset' => 200,
    /** Lookups wait for this many advisory requests, or for two seconds. */
    hold: 0,
    /** The one package whose lookup waits, or every lookup. */
    held: undefined as string | undefined,
  }
  const posts: Bodies[] = []
  /** How many advisory requests had arrived when each lookup was answered. */
  const arrived: number[] = []
  const arrivedFor: Record<string, number> = {}
  let waiting: (() => void)[] = []

  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk) => chunks.push(chunk))
    incoming.on('end', async () => {
      if (incoming.method === 'POST') {
        const body = JSON.parse(String(Buffer.concat(chunks))) as Bodies
        posts.push(body)
        if (posts.length >= state.hold) for (const release of waiting.splice(0)) release()
        const status = state.status(body)
        if (status === 0) return
        if (status === 'reset') {
          response.writeHead(200, { 'content-length': '500' })
          return void response.write('{', () =>
            setTimeout(() => incoming.socket.resetAndDestroy(), 50)
          )
        }
        if (status !== 200) return void response.writeHead(status).end('{}')
        const endpoint = advisoryEndpoint(state.holes, { looksAt: state.looksAt })
        const answer = await endpoint.fetch('', { body: JSON.stringify(body) })
        return void response.writeHead(200).end(await answer.text())
      }
      // Whatever path the registry is at.
      const name = String(incoming.url).split('/').at(-1) as string
      if (posts.length < state.hold && (state.held ?? name) === name) {
        await Promise.race([
          new Promise<void>((resolve) => waiting.push(resolve)),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ])
      }
      arrived.push(posts.length)
      arrivedFor[name] = posts.length
      const versions = state.versions[name]
      if (!versions) return void response.writeHead(404).end('{}')
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: state.latest[name] },
          versions: Object.fromEntries(versions.map((version) => [version, { name, version }])),
        })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    posts,
    arrived,
    arrivedFor,
    host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      waiting = []
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

let npm: Awaited<ReturnType<typeof registry>>
let dir: string
let cache: string
const originalExitCode = process.exitCode

const write = (path: string, content: unknown) => {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content))
}
const depend = (dependencies: Record<string, string>) =>
  write('package.json', { name: 'p', dependencies })
const use = (host: string) => {
  write('.npmrc', `registry=http://${host}/\n`)
  // Read again: inup keeps the config of a folder for as long as the process lives.
  useNpmConfigFrom(tmpdir())
}

beforeEach(async () => {
  npm = await registry()
  dir = mkdtempSync(join(tmpdir(), 'inup-ahead-'))
  cache = mkdtempSync(join(tmpdir(), 'inup-ahead-cache-'))
  setEtagCacheRoot(cache)
  use(npm.host)
  // What --apply installs with: a real npm would ask this registry for what it doesn't have.
  write('bin/npm', '#!/bin/sh\nexit 0\n')
  write('bin/npm.cmd', '@exit /b 0\r\n')
  chmodSync(join(dir, 'bin/npm'), 0o755)
  vi.stubEnv('PATH', `${join(dir, 'bin')}${delimiter}${process.env.PATH}`)
  write('package-lock.json', '{}\n')
  depend({ vuln: '1.0.0', other: '1.0.0', clean: '1.0.0' })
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

async function run(options: Record<string, unknown> = {}) {
  let printed = ''
  let warned = ''
  vi.spyOn(console, 'log').mockImplementation((text) => {
    printed += `${text}\n`
  })
  const note = (text: unknown) => {
    warned += `${text}\n`
  }
  vi.spyOn(console, 'error').mockImplementation(note)
  vi.spyOn(console, 'warn').mockImplementation(note)
  const from = npm.posts.length
  const answered = npm.arrived.length
  process.exitCode = undefined
  await runCli({
    dir,
    exclude: '',
    maxDepth: '10',
    native: false,
    packages: [],
    json: true,
    minimumReleaseAge: '0',
    ...options,
  } as any)
  vi.restoreAllMocks()
  return {
    printed,
    warned,
    exitCode: process.exitCode,
    posts: npm.posts.slice(from),
    /** Advisory requests of this run that were in before its first lookup was answered. */
    early: npm.arrived[answered] - from,
  }
}

/** The same run by somebody who never ran inup here. */
async function runAnew(options: Record<string, unknown> = {}) {
  const other = mkdtempSync(join(tmpdir(), 'inup-ahead-anew-'))
  setEtagCacheRoot(other)
  try {
    return await run(options)
  } finally {
    setEtagCacheRoot(cache)
    rmSync(other, { recursive: true, force: true })
  }
}

/** A question about other versions than the declared one. */
const isSecond = (body: Bodies) => Object.values(body).some((versions) => versions.length > 1)

const sorted = (posts: Bodies[]) => posts.map((body) => JSON.stringify(body)).sort()

describe('a run that follows another', { timeout: 10_000 }, () => {
  it('sends all its advisory requests before the lookups are in, and no more of them', async () => {
    const first = await run()
    expect(first.posts.length).toBeGreaterThan(1)
    npm.state.hold = npm.posts.length + first.posts.length

    const second = await run()

    expect(second.printed).toBe(first.printed)
    expect(second.warned).toBe(first.warned)
    expect(sorted(second.posts)).toEqual(sorted(first.posts))
    expect(second.early).toBe(first.posts.length)
  })

  it.each([
    ['--check', { check: true, json: false }],
    ['the text report', { json: false }],
    ['--agent', { agent: true, json: false }],
  ])('does the same for %s', async (_what, options) => {
    const first = await run(options)
    npm.state.hold = npm.posts.length + first.posts.length

    const second = await run(options)

    expect(second.printed).toBe(first.printed)
    expect(second.exitCode).toBe(first.exitCode)
    expect(second.early).toBe(first.posts.length)
  })

  it('keeps what --agent asks apart from what --json asks', async () => {
    await run()
    await run({ agent: true, json: false })
    const anew = await runAnew()

    const again = await run()

    expect(again.printed).toBe(anew.printed)
    expect(sorted(again.posts)).toEqual(sorted(anew.posts))
  })

  it('has the report of a run that remembers nothing when versions came out since', async () => {
    await run()
    npm.state.versions.vuln.push('3.1.0')
    npm.state.latest.vuln = '3.1.0'
    npm.state.versions.other.push('2.0.0')

    const second = await run()
    const anew = await runAnew()

    expect(second.printed).toBe(anew.printed)
    expect(second.warned).toBe(anew.warned)
    expect(second.printed).toContain('3.1.0')
  })

  it('does when another version is installed than before', async () => {
    write('node_modules/vuln/package.json', { name: 'vuln', version: '1.0.0' })
    await run()
    write('node_modules/vuln/package.json', { name: 'vuln', version: '2.0.0' })

    const second = await run()
    const anew = await runAnew()

    expect(second.printed).toBe(anew.printed)
    expect(second.printed).toContain('"installed": "2.0.0"')
  })

  it('does when the advisories changed, which are never remembered', async () => {
    await run()
    npm.state.holes = {
      vuln: [{ ghsa: 'GHSA-9', severity: 'critical', ranges: { 9: '<2.0.0' } }],
    }

    const second = await run()
    const anew = await runAnew()

    expect(second.printed).toBe(anew.printed)
    expect(second.printed).toContain('GHSA-9')
    expect(second.printed).not.toContain('GHSA-1')
  })

  it('asks nothing about a package that the project no longer declares', async () => {
    await run()
    depend({ other: '1.0.0', clean: '1.0.0' })

    const second = await run()
    const anew = await runAnew()

    expect(second.printed).toBe(anew.printed)
    expect(second.posts.some((body) => 'vuln' in body)).toBe(false)
  })

  it('tells another registry nothing that it was not told by this run', async () => {
    write('node_modules/vuln/package.json', { name: 'vuln', version: '1.0.0-internal.7' })
    await run()
    const moved = await registry()
    try {
      rmSync(join(dir, 'node_modules'), { recursive: true })
      use(moved.host)
      const before = npm.posts.length

      await run()

      expect(npm.posts).toHaveLength(before)
      expect(JSON.stringify(moved.posts)).not.toContain('internal')
    } finally {
      await moved.close()
    }
  })

  it.each([
    ['refuses it as too big', 413],
    ['fails on it', 500],
    ['cuts the connection over it', 'reset'],
  ] as const)(
    'takes the failure of what was asked ahead for its own when the registry %s',
    async (_what, failure) => {
      depend({ other: '1.0.0', clean: '1.0.0' })
      await run()
      // Once: asked again, it would answer, and the report would be another. A 500 is sent once
      // more, so there it takes two.
      const failOnce = () => {
        let failures = failure === 500 ? 2 : 1
        npm.state.status = (body) => (isSecond(body) && failures-- > 0 ? failure : 200)
      }
      failOnce()
      const anew = await runAnew()
      failOnce()

      const second = await run()

      expect(anew.printed).toContain('"fixUnknown": true')
      expect(second.printed).toBe(anew.printed)
      expect(second.warned).toBe(anew.warned)
      expect(sorted(second.posts)).toEqual(sorted(anew.posts))
    }
  )

  it('does not wait a second time for a registry that does not answer', async () => {
    depend({ other: '1.0.0', clean: '1.0.0' })
    await run()
    npm.state.status = (body) => (isSecond(body) ? 0 : 200)
    const anew = await runAnew()

    const started = Date.now()
    const second = await run()

    expect(Date.now() - started).toBeLessThan(TIMEOUT * 1.8)
    expect(second.printed).toBe(anew.printed)
    expect(second.warned).toBe(anew.warned)
    expect(second.warned).toContain(`no answer within ${TIMEOUT / 1000} s`)
    expect(second.posts).toHaveLength(2)
  })

  it.each([
    ['--json', {}],
    ['--agent', { agent: true, json: false }],
  ])(
    'asks once more when the question that failed was not the one of this run: %s',
    async (_what, options) => {
      depend({ other: '1.0.0', clean: '1.0.0' })
      await run(options)
      npm.state.versions.other.push('1.2.0')
      npm.state.latest.other = '1.2.0'
      const anew = await runAnew(options)
      // Refuses the question of before, as for its size.
      npm.state.status = (body) => (isSecond(body) && !body.other.includes('1.2.0') ? 413 : 200)

      const second = await run(options)

      expect(second.printed).toBe(anew.printed)
      expect(second.warned).toBe(anew.warned)
      expect(second.posts).toHaveLength(anew.posts.length + 1)
    }
  )

  it('leaves no version unmarked at a mirror that looks at the first of a list only', async () => {
    npm.state.versions = { alpha: ['1.0.0', '1.0.5'], beta: ['1.0.0', '1.1.0', '2.0.0'] }
    npm.state.latest = { alpha: '1.0.5', beta: '2.0.0' }
    npm.state.holes = {
      alpha: [{ ghsa: 'GHSA-a', severity: 'high', ranges: { 11: '<1.1.0' } }],
      beta: [{ ghsa: 'GHSA-b', severity: 'high', ranges: { 12: '>=2.0.0' } }],
    }
    npm.state.looksAt = (versions) => versions.slice(0, 1)
    depend({ alpha: '^1.0.0', beta: '^1.0.0' })
    const agent = { agent: true, json: false }
    await run(agent)
    // The newest version of alpha is now one that the mirror's answer says nothing about.
    npm.state.versions.alpha.push('1.3.0')
    npm.state.latest.alpha = '1.3.0'

    const second = await run(agent)
    const anew = await runAnew(agent)

    expect(anew.warned).toContain('2 package(s) not audited: alpha, beta')
    expect(second.warned).toBe(anew.warned)
    expect(second.printed).toBe(anew.printed)
  })

  it('keeps no address of the registry, which may have a secret in its path', async () => {
    use(`${npm.host}/a-secret-path`)
    const first = await run()
    npm.state.hold = npm.posts.length + first.posts.length

    const second = await run()

    // It still knows where it asked, without saying where that is.
    expect(second.early).toBe(first.posts.length)
    const kept = readdirSync(cache, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf-8'))
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.join('\n')).not.toContain('a-secret-path')
    expect(kept.join('\n')).not.toContain(npm.host)
  })

  it('says the same as a first run when the registry answers for one package only', async () => {
    await run()
    npm.state.status = (body) => (body.vuln && body.vuln.length > 1 ? 500 : 200)

    const second = await run()
    const anew = await runAnew()

    expect(second.printed).toBe(anew.printed)
    expect(second.warned).toBe(anew.warned)
    expect(second.printed).toContain('"fixUnknown": true')
  })

  it('does not take an answer that leaves out what the first request found', async () => {
    await run()
    // As a registry that now looks at the last version of a list only.
    npm.state.looksAt = (versions) => versions.slice(-1)

    const second = await run()
    const anew = await runAnew()

    expect(second.printed).toBe(anew.printed)
    expect(second.warned).toBe(anew.warned)
  })

  const entries = () => {
    const [generation] = readdirSync(cache)
    return readdirSync(join(cache, generation))
      .map((file) => join(cache, generation, file))
      .filter((file) => readFileSync(file, 'utf-8').startsWith('{"rounds"'))
  }

  it.each([
    ['no JSON', '{"rounds":'],
    ['something else', '{"rounds":{"vuln":["1.0.0"]}}'],
    ['a list that is no list', '{"rounds":[[["vuln","here",[]]],7]}'],
    ['a version that is none', '{"rounds":[[["vuln","REGISTRY",["latest"]]]]}'],
    ['huge', `{"rounds":[[["vuln","REGISTRY",["1.0.0"]]]],"more":"${'x'.repeat(2_000_000)}"}`],
  ])('reads a cache entry with %s as none', async (_what, content) => {
    const first = await run()
    const [entry] = entries()
    // As inup tells this registry from others.
    const registry = createHash('sha256').update(`http://${npm.host}`).digest('hex')
    writeFileSync(entry, content.replaceAll('REGISTRY', registry))

    const second = await run()

    expect(second.printed).toBe(first.printed)
    expect(sorted(second.posts)).toEqual(sorted(first.posts))
  })

  it('asks nothing ahead with --apply, whose versions are others after the install', async () => {
    const first = await run()
    npm.state.hold = npm.posts.length + first.posts.length

    const applied = await run({ apply: true })

    expect(applied.early).toBe(1)
  })
})

describe('a first run', { timeout: 10_000 }, () => {
  /**
   * Runs while the lookup of the package without a hole is held until one request more than those
   * about the declared versions is in.
   */
  const slowly = async (options: Record<string, unknown> = {}, declared = 1) => {
    const from = npm.posts.length
    npm.state.hold = from + declared + 1
    npm.state.held = 'clean'
    const result = await runAnew(options)
    npm.state.hold = 0
    return { ...result, before: npm.arrivedFor.clean - from }
  }

  it.each([
    ['--json', {}],
    ['--check', { check: true, json: false }],
    ['the text report', { json: false }],
  ])(
    'does not wait for the other lookups to ask about the vulnerable packages: %s',
    async (_what, options) => {
      const quick = await runAnew(options)

      const slow = await slowly(options)

      expect(slow.before).toBe(2)
      expect(slow.printed).toBe(quick.printed)
      expect(slow.warned).toBe(quick.warned)
      expect(slow.exitCode).toBe(quick.exitCode)
      expect(sorted(slow.posts)).toEqual(sorted(quick.posts))
    }
  )

  it('asks it just once of a package that is declared twice and installed twice', async () => {
    write('package.json', {
      name: 'p',
      workspaces: ['packages/*'],
      dependencies: { vuln: '1.0.0', clean: '1.0.0' },
    })
    write('packages/a/package.json', { name: 'a', dependencies: { vuln: '^1.0.0' } })
    write('node_modules/vuln/package.json', { name: 'vuln', version: '1.0.0' })
    write('packages/a/node_modules/vuln/package.json', { name: 'vuln', version: '1.1.0' })
    const quick = await runAnew()

    // The two specifiers of vuln are audited one by one.
    const slow = await slowly({}, 2)

    expect(slow.before).toBe(3)
    expect(slow.posts).toHaveLength(quick.posts.length)
    expect(slow.printed).toBe(quick.printed)
  })

  it.each([
    ['refuses it as too big', 413],
    ['fails on it', 500],
    ['cuts the connection over it', 'reset'],
  ] as const)(
    'takes the failure of what was asked early for its own when the registry %s',
    async (_what, failure) => {
      depend({ other: '1.0.0', clean: '1.0.0' })
      const failOnce = () => {
        // A 500 is sent once more.
        let failures = failure === 500 ? 2 : 1
        npm.state.status = (body) => (isSecond(body) && failures-- > 0 ? failure : 200)
      }
      failOnce()
      const quick = await runAnew()
      failOnce()

      const slow = await slowly()

      expect(slow.before).toBe(2)
      expect(quick.printed).toContain('"fixUnknown": true')
      expect(slow.printed).toBe(quick.printed)
      expect(slow.warned).toBe(quick.warned)
      expect(sorted(slow.posts)).toEqual(sorted(quick.posts))
    }
  )

  it('does not wait a second time for a registry that does not answer what was asked early', async () => {
    depend({ other: '1.0.0', clean: '1.0.0' })
    npm.state.status = (body) => (isSecond(body) ? 0 : 200)

    const started = Date.now()
    const slow = await slowly()

    expect(Date.now() - started).toBeLessThan(TIMEOUT * 1.8)
    expect(slow.before).toBe(2)
    expect(slow.warned).toContain(`no answer within ${TIMEOUT / 1000} s`)
    expect(slow.posts).toHaveLength(2)
  })

  it('goes on as before when what is asked early cannot be put together', async () => {
    const quick = await runAnew()
    const asked = vi.spyOn(KnownAdvisories.prototype, 'question').mockImplementation(() => {
      throw new Error('made up')
    })

    const slow = await slowly()

    expect(asked).toHaveBeenCalled()
    expect(slow.before).toBe(1)
    expect(slow.exitCode).toBe(quick.exitCode)
    expect(slow.printed).toBe(quick.printed)
    expect(slow.warned).toBe(quick.warned)
  })

  it('asks --agent about everything at once, as it says something on every update', async () => {
    const quick = await runAnew({ agent: true, json: false })

    const slow = await slowly({ agent: true, json: false })

    expect(slow.before).toBe(1)
    expect(sorted(slow.posts)).toEqual(sorted(quick.posts))
  })
})
