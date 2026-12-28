import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import {
  APP,
  askedNames,
  expectedOutcome,
  outcome,
  ROWS,
  type Row,
  writeRow,
} from '../fixtures/private-registry-rows'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { recordRegistries } from '../helpers/registry-recorder'

/**
 * Which registry may learn which package name: every row of the table, `.npmrc` files included,
 * through `runCli` over real HTTP. One local server answers and writes down every request, whatever
 * its host. private-registry-names-cli.test.ts does the same with the built CLI.
 */

let registries: Awaited<ReturnType<typeof recordRegistries>>
let root: string
let stdout: string[]
let stderr: string[]
let restoreNpmConfig: () => void

beforeAll(async () => {
  registries = await recordRegistries()
  setEtagCacheEnabled(false)
})

afterAll(async () => {
  setEtagCacheEnabled(true)
  await registries.close()
})

beforeEach(() => {
  clearPackageCache()
  clearRegistryTargetCache()
  registries.requests.length = 0
  registries.escaped.length = 0
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-private-')))

  restoreNpmConfig = isolateNpmConfig(root)

  stdout = []
  stderr = []
  for (const method of ['log', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => stdout.push(args.join(' ')))
  }
  for (const method of ['warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => stderr.push(args.join(' ')))
  }
  registries.install()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  restoreNpmConfig()
  rmSync(root, { recursive: true, force: true })
})

async function run({ dir = 'app', cwd, env = {}, packageManager, ...row }: Partial<Row>) {
  writeRow(root, { ...row, cwd })
  if (cwd) vi.spyOn(process, 'cwd').mockReturnValue(join(root, cwd))
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value.replaceAll('<root>', root))
  }
  const options = { exclude: '', maxDepth: '10', json: true, native: false, packageManager }
  await runCli({ ...options, dir: join(root, dir) } as never)
  expect(registries.escaped).toEqual([])
}

for (const [group, rows] of Object.entries(ROWS)) {
  describe(group, () => {
    it.each(rows)('$name', async (row) => {
      await run(row)

      expect(askedNames(registries.requests)).toEqual(row.asked)
      expect(outcome(root, stdout.join(''), stderr)).toEqual(expectedOutcome(row))
    })
  })
}

describe('credentials', () => {
  /** The `authorization` header each registry got, over all requests to it. */
  const credentials = () => {
    const sent: Record<string, Set<string | undefined>> = {}
    for (const { host, path, headers } of registries.requests) {
      const registry = `${host}/${path.split('/')[1]}`
      sent[registry] ??= new Set()
      sent[registry].add(headers.authorization)
    }
    return Object.fromEntries(Object.entries(sent).map(([key, values]) => [key, [...values]]))
  }

  it('an _auth goes to the default registry, not to another path on the same host', async () => {
    await run({
      files: {
        'app/package.json': APP,
        'app/.npmrc': '@acme:registry=https://npm.company.example/theirs/',
        'home/.npmrc': 'registry=https://npm.company.example/ours/\n_auth=dXNlcjpwYXNz',
      },
    })

    expect(credentials()).toEqual({
      'npm.company.example/ours': ['Basic dXNlcjpwYXNz'],
      'npm.company.example/theirs': [undefined],
    })
  })

  it('an _auth of the user does not go to a registry that the project chose', async () => {
    await run({
      files: {
        'app/package.json': APP,
        'app/.npmrc': 'registry=https://npm.company.example/theirs/',
        'home/.npmrc': 'registry=https://npm.company.example/ours/\n_auth=dXNlcjpwYXNz',
      },
    })

    expect(credentials()).toEqual({ 'npm.company.example/theirs': [undefined] })
  })

  it('a token goes to the path it is written for', async () => {
    await run({
      files: {
        'app/package.json': APP,
        'app/.npmrc':
          'registry=https://npm.company.example/ours/\n@acme:registry=https://npm.company.example/theirs/',
        'home/.npmrc': '//npm.company.example/ours/:_authToken=made-up',
      },
    })

    expect(credentials()).toEqual({
      'npm.company.example/ours': ['Bearer made-up'],
      'npm.company.example/theirs': [undefined],
    })
  })
})
