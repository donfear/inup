import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import Ajv from 'ajv'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * report-schema.json is a published contract: scripts and agents validate `inup --json` against it.
 * These tests hold it to what the real CLI prints, field by field, and hold the reference page to
 * the schema. Registry lookups, the public advisory endpoint and child processes are stubbed; the
 * private registry's advisory request goes to a closed local port and really fails.
 */

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn(), spawnSync: vi.fn() }))

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawnSync: mocks.spawnSync }
})

import { runCli } from '../../src/cli'
import { advisoryEndpoint } from '../helpers/advisory-endpoint'

const ROOT = resolve(__dirname, '../..')
const schema = JSON.parse(readFileSync(join(ROOT, 'report-schema.json'), 'utf-8'))
const docs = readFileSync(join(ROOT, 'docs/guide/json-schema.md'), 'utf-8')

type Json = Record<string, any>

/** Every object schema in the document, with the property names it declares. */
function objectSchemas(node: unknown): Json[] {
  if (typeof node !== 'object' || node === null) return []
  const nested = Object.values(node).flatMap(objectSchemas)
  return 'properties' in node && typeof node.properties === 'object' ? [node, ...nested] : nested
}

/**
 * The schema with every object closed. Consumers get the open one, so a new field never breaks
 * them; here a field the schema doesn't describe has to fail.
 */
function compileClosed() {
  const closed = structuredClone(schema)
  for (const object of objectSchemas(closed)) object.additionalProperties = false
  return new Ajv({ strict: true, allErrors: true, allowUnionTypes: true }).compile(closed)
}

const validate = compileClosed()
const expectValid = (report: unknown) =>
  expect(validate(report), JSON.stringify(validate.errors, null, 2)).toBe(true)

/** Every key used anywhere in a report. */
function keysOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(keysOf)
  if (typeof node !== 'object' || node === null) return []
  return Object.entries(node).flatMap(([key, value]) => [key, ...keysOf(value)])
}

const DAY = 24 * 60 * 60 * 1000
const old = new Date(Date.now() - 90 * DAY).toISOString()
const fresh = new Date(Date.now() - DAY).toISOString()

const versions = (extra: Json = {}) => ({
  latestVersion: '2.0.0',
  allVersions: ['2.0.0', '1.5.0', '1.0.0'],
  publishTimes: { '2.0.0': old, '1.5.0': old, '1.0.0': old },
  ...extra,
})

describe('report-schema.json', () => {
  let root: string
  const originalExitCode = process.exitCode
  const realFetch = globalThis.fetch

  const write = (path: string, content: unknown) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }

  const report = async (options: Json = {}): Promise<Json> => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await runCli({
      dir: root,
      exclude: '',
      ignore: '',
      maxDepth: '10',
      native: false,
      json: true,
      ...options,
    })
    const printed = String(log.mock.calls.at(-1)?.[0])
    log.mockRestore()
    return JSON.parse(printed)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    root = mkdtempSync(join(tmpdir(), 'inup-report-schema-'))

    mocks.fetchPackageVersions.mockImplementation(
      async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
        const special: Json = {
          // Every version is deprecated, so the newest is on offer all the same.
          fine: versions({
            deprecations: [{ text: 'use better', runs: [[0, 3]] }],
            engines: [{ text: '>=99', runs: [[0, 1]] }],
          }),
          young: versions({
            latestVersion: '1.6.0',
            allVersions: ['1.6.0', '1.5.0', '1.0.0'],
            publishTimes: { '1.6.0': fresh, '1.5.0': old, '1.0.0': old },
          }),
          stuck: {
            latestVersion: '1.5.0',
            allVersions: ['1.6.0', '1.5.0'],
            publishTimes: { '1.6.0': fresh, '1.5.0': old },
          },
          barred: versions({ publishTimes: { '2.0.0': fresh, '1.5.0': old, '1.0.0': old } }),
          broken: {
            latestVersion: '1.5.0',
            allVersions: ['1.5.0', '1.4.0'],
            publishTimes: { '1.5.0': fresh, '1.4.0': old },
          },
          // The tag stays on 1.5.0, and the author takes 1.5.0 back. 2.0.0 is too new as well.
          tagged: versions({
            latestTag: '1.5.0',
            publishTimes: { '2.0.0': fresh, '1.5.0': old, '1.0.0': old },
            deprecations: [{ text: 'broken build', runs: [[1, 2]] }],
          }),
          missing: { latestVersion: 'unknown', allVersions: [] },
        }
        for (const name of names) {
          opts.onPackageReady?.({ packageName: name, data: special[name] ?? versions() })
        }
      }
    )
    const hole = (id: number, range: string) => ({
      ghsa: `GHSA-${id}`,
      severity: 'high',
      ranges: { [id]: range },
    })
    const advisories = advisoryEndpoint(
      {
        fine: [hole(1, '<1.5.0')],
        // Fixed by the version the cooldown holds back, and by none on offer.
        young: [hole(2, '<1.6.0')],
        stuck: [hole(3, '<9.0.0')],
        // Two fixed by the major that the config and the cooldown both keep out, which has another.
        barred: [hole(6, '<2.0.0'), hole(7, '<2.0.0'), hole(8, '2.0.0')],
        // The installed version is the bad release.
        broken: [hole(5, '1.5.0')],
        // Fixed above the tag only.
        tagged: [hole(9, '<1.5.0'), hole(10, '<2.0.0')],
        dark: [hole(4, '<1.5.0')],
      },
      // Whether an upgrade fixes `dark` stays unknown.
      {
        status: (request) => (request > 0 && advisories.asked[request - 1].dark ? 503 : 200),
      }
    )
    // `npm test` fails while `breaks` is upgraded, and the install while `refused` is.
    mocks.spawnSync.mockImplementation((command: string) => {
      const manifest = readFileSync(join(root, 'package.json'), 'utf-8')
      const culprit = command === 'npm test' ? 'breaks' : 'refused'
      return { status: manifest.includes(`"${culprit}": "^1.5.0"`) ? 1 : 0 }
    })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url) === 'https://registry.npmjs.org/fine/2.0.0') {
        return Response.json({ repository: { url: 'git+https://github.com/octo/fine.git' } })
      }
      if (String(url) === 'https://raw.githubusercontent.com/octo/fine/HEAD/CHANGELOG.md') {
        return new Response(`## 2.0.0\n\n${'- renames things\n'.repeat(1000)}`)
      }
      if (/github/.test(String(url))) return new Response('', { status: 404 })
      if (!String(url).startsWith('https://registry.npmjs.org/')) return realFetch(url, init)
      return advisories.fetch(url, init)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  it('compiles as a strict draft-07 schema that lets new fields through', () => {
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#')
    const open = new Ajv({ strict: true, allowUnionTypes: true }).compile(schema)
    const empty = {
      schemaVersion: 2,
      summary: {
        total: 0,
        outdated: 0,
        major: 0,
        vulnerable: 0,
        heldFixes: 0,
        auditFailed: 0,
        heldByCooldown: 0,
        failed: 0,
        unreadable: 0,
        unreadableFolders: 0,
        skipped: 0,
        applied: 0,
      },
      outdated: [],
      heldByCooldown: [],
      notOffered: [],
      vulnerableWithoutUpdate: [],
      failed: [],
      unaudited: [],
      unreadable: [],
      unreadableFolders: [],
      skipped: [],
      ignored: [],
    }
    expect(open(empty)).toBe(true)
    expect(open({ ...empty, addedLater: true })).toBe(true)
    expect(open({ ...empty, schemaVersion: 3 })).toBe(false)
  })

  it('describes every field the CLI prints, and the CLI prints every field it describes', async () => {
    write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
    write('.npmrc', 'registry=https://registry.npmjs.org/\n@down:registry=http://127.0.0.1:9/\n')
    write(
      'pnpm-workspace.yaml',
      'packages:\n  - packages/*\ncatalog:\n  shared: ^1.0.0\n  tagged: ^1.0.0\n  missing: ^1.0.0\n  stuck: ^1.5.0\npatchedDependencies:\n  patched@1.0.0: patches/patched.patch\n'
    )
    write('inup.config.jsonc', {
      ignoreMajor: ['capped', 'barred'],
      minimumReleaseAge: 10080,
      ignore: ['skipped'],
    })
    write('package.json', {
      name: 'root',
      dependencies: {
        fine: '^1.0.0',
        breaks: '^1.0.0',
        refused: '^1.0.0',
        capped: '^1.0.0',
        young: '^1.0.0',
        patched: '^1.0.0',
        shared: 'catalog:',
        tagged: 'catalog:',
        missing: 'catalog:',
        stuck: 'catalog:',
        broken: '^1.5.0',
        barred: '^1.5.0',
        skipped: '^1.0.0',
        '@down/sdk': '^1.0.0',
      },
    })
    write('packages/bad/package.json', '{"name": "bad",}')
    write('node_modules/fine/package.json', { name: 'fine', version: '1.4.0' })
    write('node_modules/stuck/package.json', { name: 'stuck', version: '1.5.0' })

    // chmod takes nothing away from root, and Windows has no such bits.
    const canLock = process.platform !== 'win32' && process.getuid?.() !== 0
    mkdirSync(join(root, 'locked'))
    if (canLock) chmodSync(join(root, 'locked'), 0o000)

    const scanned = await report()
    const noted = await report({ packages: ['fine'], changelog: true })
    write('templates/new/package.json', { name: 'new', dependencies: { extra: '^1.0.0' } })
    const applied = await report({ apply: true, verify: 'npm test' })
    write('dark/package.json', { name: 'dark-side', dependencies: { dark: '^1.0.0' } })
    const dark = await report({ dir: join(root, 'dark') })
    chmodSync(join(root, 'locked'), 0o755)
    const reports = [scanned, noted, applied, dark]
    for (const one of reports) expectValid(one)

    const seen = new Set(reports.flatMap(keysOf))
    const described = new Set(objectSchemas(schema).flatMap((o) => Object.keys(o.properties)))
    // Only a folder that can't be opened has a `path`.
    const missed = [...described].filter((key) => !seen.has(key) && (canLock || key !== 'path'))
    expect(missed).toEqual([])

    // And it says what the run did: written, put back, or left alone.
    const outcome = applied.outdated.map((entry: Json) => [
      entry.name,
      entry.applied ?? entry.revertedByVerify ?? entry.heldByPatch,
    ])
    expect(outcome).toEqual([
      ['@down/sdk', '^1.5.0'],
      ['breaks', 'npm test'],
      ['capped', '^1.5.0'],
      ['extra', '^1.5.0'],
      ['fine', '^1.5.0'],
      ['patched', 'patched@1.0.0'],
      ['refused', 'npm test'],
      ['shared', '^1.5.0'],
      ['young', '^1.5.0'],
    ])
    expect(applied.summary.applied).toBe(6)
    expect(applied.notInstalled).toEqual([
      { packageJsonPath: join(root, 'templates/new/package.json'), reason: 'neverInstalled' },
    ])
    expect(applied.unreadable).toEqual([
      {
        packageJsonPath: join(root, 'packages/bad/package.json'),
        reason: expect.stringContaining('JSON'),
      },
    ])
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).dependencies).toEqual({
      fine: '^1.5.0',
      breaks: '^1.0.0',
      refused: '^1.0.0',
      capped: '^1.5.0',
      young: '^1.5.0',
      patched: '^1.0.0',
      shared: 'catalog:',
      tagged: 'catalog:',
      missing: 'catalog:',
      stuck: 'catalog:',
      broken: '^1.5.0',
      barred: '^1.5.0',
      skipped: '^1.0.0',
      '@down/sdk': '^1.5.0',
    })
    expect(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf-8')).toContain('shared: ^1.5.0')
  }, 30_000)

  it('accepts a report with the audit off', async () => {
    write('package.json', { name: 'root', dependencies: { fine: '^1.0.0' } })

    const unaudited = await report({ audit: false })

    expect(unaudited.summary.vulnerable).toBeNull()
    expectValid(unaudited)
  }, 20_000)
})

describe('docs/guide/json-schema.md', () => {
  it('names every field in the schema', () => {
    const described = objectSchemas(schema).flatMap((o) => Object.keys(o.properties))
    const undocumented = described.filter(
      (key) => !new RegExp(`\`${key}\`|\\b${key}\\??:`).test(docs)
    )
    expect(undocumented).toEqual([])
  })

  it('shows an example that is a valid report', () => {
    const example = /## Example\n+```json\n([\s\S]+?)\n```/.exec(docs)?.[1]
    expectValid(JSON.parse(example ?? 'null'))
  })
})
