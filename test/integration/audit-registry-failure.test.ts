import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * One scoped registry that cannot answer the advisory request (down, or without the bulk
 * endpoint, like many private registries) must cost only its own packages' audit — not every
 * advisory in the repo. This drives the real CLI → detector → per-version audit → advisory
 * checker chain over a temp project whose `.npmrc` points a scope at a closed local port, so
 * that registry's request really fails (connection refused). Only the registry lookups and the
 * public advisory endpoint are stubbed.
 */

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn() }))

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

import { runCli } from '../../src/cli'

// Port 9 (discard) is closed on any dev machine or CI runner: the connection is refused.
const DOWN_REGISTRY = 'http://127.0.0.1:9'
const PUBLIC_BULK = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'

const VERSIONS: Record<string, { latestVersion: string; allVersions: string[] }> = {
  axios: { latestVersion: '1.16.1', allVersions: ['1.16.1', '0.27.2', '0.27.0'] },
  '@down/sdk': { latestVersion: '3.0.0', allVersions: ['3.0.0', '2.4.0', '2.0.0'] },
  '@down/ui': { latestVersion: '1.0.0', allVersions: ['1.0.0'] },
}

let projectDir: string
const originalExitCode = process.exitCode
const realFetch = globalThis.fetch
let publicAdvisoryRequests: Array<Record<string, string[]>>

function writeProject(dependencies: Record<string, string>) {
  writeFileSync(join(projectDir, 'package-lock.json'), '{}\n')
  writeFileSync(
    join(projectDir, '.npmrc'),
    `registry=https://registry.npmjs.org/\n@down:registry=${DOWN_REGISTRY}/\n`
  )
  writeFileSync(
    join(projectDir, 'package.json'),
    `${JSON.stringify({ name: 'fixture-root', dependencies }, null, 2)}\n`
  )
}

function cliOptions(overrides: Record<string, unknown>) {
  return { dir: projectDir, exclude: '', maxDepth: '10', native: false, ...overrides } as any
}

describe('advisory audit when one registry fails', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.exitCode = 0
    publicAdvisoryRequests = []
    projectDir = mkdtempSync(join(tmpdir(), 'inup-audit-down-'))

    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        for (const name of names) opts.onPackageReady?.({ packageName: name, data: VERSIONS[name] })
      }
    )

    // The public advisory endpoint answers; every other request goes to the real network
    // stack, so the request to the closed port fails exactly as it would in a real run.
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url !== PUBLIC_BULK) return realFetch(url, init)
      const body = JSON.parse(String(init.body)) as Record<string, string[]>
      publicAdvisoryRequests.push(body)
      return new Response(
        JSON.stringify(
          body.axios
            ? {
                axios: [
                  {
                    id: 1097679,
                    title: 'Server-Side Request Forgery in axios',
                    severity: 'high',
                    url: 'https://github.com/advisories/GHSA-8hc4-vh64-cxmj',
                    vulnerable_versions: '<1.0.0',
                  },
                ],
              }
            : {}
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(projectDir, { recursive: true, force: true })
    process.exitCode = originalExitCode
    vi.restoreAllMocks()
  })

  it('keeps the public advisories, flags the scoped packages, and names the failed registry', async () => {
    writeProject({ axios: '^0.27.0', '@down/sdk': '^2.0.0', '@down/ui': '^1.0.0' })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await runCli(cliOptions({ json: true, check: true }))

    // The scoped names never went to the public endpoint.
    expect(publicAdvisoryRequests).toEqual([{ axios: ['0.27.0'] }])

    const report = JSON.parse(String(log.mock.calls[0][0]))
    expect(report.summary).toMatchObject({ outdated: 2, vulnerable: 1, auditFailed: 1, failed: 0 })
    const byName = new Map(report.outdated.map((entry: { name: string }) => [entry.name, entry]))
    expect(byName.get('axios')).toMatchObject({
      vulnerability: { count: 1, highestSeverity: 'high', fixedByLatest: true },
    })
    expect(byName.get('axios')).not.toHaveProperty('auditFailed')
    expect(byName.get('@down/sdk')).toMatchObject({ auditFailed: true })
    expect(byName.get('@down/sdk')).not.toHaveProperty('vulnerability')

    const warnings = error.mock.calls.map(([line]) => String(line))
    const auditWarnings = warnings.filter((line) => line.includes('vulnerabilities could not'))
    // Both scoped packages were held by the failed registry, the up-to-date one included.
    expect(auditWarnings).toHaveLength(1)
    expect(auditWarnings[0]).toContain(`could not be checked at ${DOWN_REGISTRY}`)
    expect(auditWarnings[0]).toContain('2 package(s) not audited: @down/sdk, @down/ui')
    // --check gates on updates, not on the audit.
    expect(process.exitCode).toBe(1)
  })

  it('reports vulnerable as null when every outdated package sat on the failed registry', async () => {
    writeProject({ '@down/sdk': '^2.0.0' })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await runCli(cliOptions({ json: true }))

    const report = JSON.parse(String(log.mock.calls[0][0]))
    expect(report.summary).toMatchObject({ outdated: 1, vulnerable: null, auditFailed: 1 })
    expect(report.outdated[0]).toMatchObject({ name: '@down/sdk', auditFailed: true })
    expect(publicAdvisoryRequests).toEqual([])
  })

  it('warns once about a registry, however many versions of a package it holds', async () => {
    writeProject({ axios: '^0.27.0' })
    for (let i = 0; i < 40; i++) {
      const dir = join(projectDir, 'packages', `p${i}`)
      mkdirSync(dir, { recursive: true })
      const manifest = { name: `p${i}`, dependencies: { '@down/sdk': `^2.0.${i}` } }
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await runCli(cliOptions({ json: true }))

    const warnings = error.mock.calls.flat().filter((line) => line.includes('vulnerabilities'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('1 package(s) not audited: @down/sdk')
    const report = JSON.parse(String(log.mock.calls[0][0]))
    expect(report.summary).toMatchObject({ outdated: 41, vulnerable: 1, auditFailed: 1 })
  })

  it('never prints a token, not even one with a line break in it', async () => {
    writeProject({ '@down/sdk': '^2.0.0' })
    appendFileSync(join(projectDir, '.npmrc'), `//127.0.0.1:9/:_authToken=\${INUP_TEST_TOKEN}\n`)
    vi.stubEnv('INUP_TEST_TOKEN', 'npm_first\nsecond')
    const printed = (['log', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {})
    )

    await runCli(cliOptions({ json: true }))

    const text = printed.flatMap((spy) => spy.mock.calls.flat()).join('\n')
    expect(text).toContain(`could not be checked at ${DOWN_REGISTRY} — its credentials`)
    expect(text).not.toContain('npm_first')
    expect(text).not.toContain('second')
  })

  it('reports a clean audit as before when no registry fails', async () => {
    writeProject({ axios: '^0.27.0' })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await runCli(cliOptions({ json: true }))

    const report = JSON.parse(String(log.mock.calls[0][0]))
    expect(report.summary).toMatchObject({ vulnerable: 1, auditFailed: 0 })
    expect(report.outdated[0]).not.toHaveProperty('auditFailed')
    expect(error.mock.calls.flat().join('\n')).not.toContain('vulnerabilities could not')
  })
})
