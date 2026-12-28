// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what .npmrc files hold
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'

/**
 * The name of a private package goes to the registry of its scope and to no other.
 *
 * Real chain, `.npmrc` files included: `runCli` run in one package of a workspace, over real HTTP to
 * two local registries. The user's config names one of them as the default registry, in place of
 * the public one; the workspace's own `.npmrc` gives `@acme` to the other.
 */

const RUN_TIMEOUT_MS = 30_000

/** A registry that has every package at 1.0.0 and 2.0.0, and everything it was sent. */
async function startRegistry() {
  const received: string[] = []
  const credentials = new Set<string | undefined>()
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const text = request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body
      received.push(`${decodeURIComponent(request.url ?? '')} ${text}`)
      credentials.add(request.headers.authorization)
      response.writeHead(200, { 'content-type': 'application/json' })
      const versions = { '1.0.0': {}, '2.0.0': {} }
      response.end(
        request.method === 'POST'
          ? '{}'
          : JSON.stringify({ 'dist-tags': { latest: '2.0.0' }, versions })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return { server, url, received, credentials }
}

describe('names of private packages', () => {
  let root: string
  let workspace: string
  let member: string
  let publicRegistry: Awaited<ReturnType<typeof startRegistry>>
  let privateRegistry: Awaited<ReturnType<typeof startRegistry>>
  let stdout: string[]
  let stderr: string[]

  beforeAll(async () => {
    publicRegistry = await startRegistry()
    privateRegistry = await startRegistry()
    setEtagCacheEnabled(false)
  })

  afterAll(async () => {
    setEtagCacheEnabled(true)
    for (const { server } of [publicRegistry, privateRegistry]) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  beforeEach(() => {
    clearPackageCache()
    clearRegistryTargetCache()
    for (const { received, credentials } of [publicRegistry, privateRegistry]) {
      received.length = 0
      credentials.clear()
    }
    root = mkdtempSync(join(tmpdir(), 'inup-private-'))
    workspace = join(root, 'workspace')
    member = join(workspace, 'packages', 'app')
    mkdirSync(member, { recursive: true })
    writeFileSync(join(workspace, 'package-lock.json'), '{}')
    writeFileSync(
      join(workspace, 'package.json'),
      JSON.stringify({ private: true, workspaces: ['packages/*'] })
    )
    writeFileSync(
      join(member, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { '@acme/secret': '^1.0.0', lodash: '^1.0.0' } })
    )
    writeFileSync(join(root, 'user.npmrc'), `registry=${publicRegistry.url}\n_auth=dXNlcjpwYXNz\n`)
    vi.stubEnv('npm_config_userconfig', join(root, 'user.npmrc'))
    vi.stubEnv('npm_config_globalconfig', join(root, 'global.npmrc'))
    // Set by a package manager that runs this test, and stronger than any file.
    vi.stubEnv('npm_config_registry', undefined)

    stdout = []
    stderr = []
    for (const method of ['log', 'info'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => stdout.push(args.join(' ')))
    }
    for (const method of ['warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => stderr.push(args.join(' ')))
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  const run = () =>
    runCli({ dir: member, exclude: '', maxDepth: '10', json: true, native: false } as never)

  it(
    'go only to the registry in the .npmrc of the workspace root, though its token is not set',
    async () => {
      writeFileSync(
        join(workspace, '.npmrc'),
        `@acme:registry=${privateRegistry.url}\n//127.0.0.1/:_authToken=\${INUP_TEST_UNSET_TOKEN}\n`
      )
      await run()

      const report = JSON.parse(stdout.join(''))
      expect(report.outdated.map((entry: { name: string }) => entry.name)).toEqual([
        '@acme/secret',
        'lodash',
      ])
      // Both the lookup and the security audit asked each registry about its own package.
      expect(privateRegistry.received).toHaveLength(2)
      expect(publicRegistry.received).toHaveLength(2)
      expect(publicRegistry.received.join('\n')).not.toContain('acme')
      expect(privateRegistry.received.join('\n')).not.toContain('lodash')
      // The user's `_auth` stays with the registry it was written for.
      expect([...publicRegistry.credentials]).toEqual(['Basic dXNlcjpwYXNz'])
      expect([...privateRegistry.credentials]).toEqual([undefined])
      expect(stderr.filter((line) => line.includes('npm config'))).toEqual([])
    },
    RUN_TIMEOUT_MS
  )

  it(
    'go nowhere when the address of their registry is not usable, and the run says why',
    async () => {
      writeFileSync(join(workspace, '.npmrc'), '@acme:registry=${INUP_TEST_UNSET_URL}\n')
      await run()

      const report = JSON.parse(stdout.join(''))
      expect(report.outdated.map((entry: { name: string }) => entry.name)).toEqual(['lodash'])
      expect(publicRegistry.received.join('\n')).not.toContain('acme')
      expect(privateRegistry.received).toEqual([])
      expect(stderr.filter((line) => line.includes('npm config'))).toEqual([
        'Warning: npm config: @acme:registry is not a usable address, so @acme packages are not looked up',
      ])
    },
    RUN_TIMEOUT_MS
  )
})
