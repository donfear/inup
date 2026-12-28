// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what the config files hold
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

  const OURS = 'https://npm.company.example/ours/'
  const THEIRS = 'https://npm.company.example/theirs/'
  /** No output may ever hold one of these, whatever becomes of them. */
  const SECRETS = /s3cret|czNjcmV0|OnMzY3JldA/
  const LOGIN = `Basic ${Buffer.from('user:s3cret').toString('base64')}`
  const yarn = (...files: object[]) => ({
    packageManager: 'yarn@4.19.0',
    'app/.yarnrc.yml': JSON.stringify(files[0]),
    'home/.yarnrc.yml': JSON.stringify(files[1] ?? {}),
  })
  const bun = (install: string, user = '') => ({
    packageManager: 'bun@1.5.0',
    'app/bunfig.toml': `[install]\n${install}`,
    'home/.bunfig.toml': `[install]\n${user}`,
  })

  it.each<{
    name: string
    files: Record<string, string>
    env?: Row['env']
    /** What the registry of the scope gets, and what the other one gets. */
    scope?: string
    others?: string
  }>([
    {
      name: 'Yarn: each token to the registry beside it',
      files: yarn({
        npmRegistryServer: THEIRS,
        npmAuthToken: 's3cret-2',
        npmScopes: { acme: { npmRegistryServer: OURS, npmAuthToken: 's3cret-1' } },
      }),
      scope: 'Bearer s3cret-1',
      others: 'Bearer s3cret-2',
    },
    {
      name: 'Yarn: a login, and a token in a variable',
      files: yarn({
        npmRegistryServer: THEIRS,
        npmAuthToken: '${INUP_TEST_TOKEN}',
        npmScopes: { acme: { npmRegistryServer: OURS, npmAuthIdent: 'user:s3cret' } },
      }),
      env: { INUP_TEST_TOKEN: 's3cret-2' },
      scope: LOGIN,
      others: 'Bearer s3cret-2',
    },
    {
      name: 'Yarn: the default token does not go to the registry of a scope, nor half a token',
      files: yarn({
        npmRegistryServer: THEIRS,
        npmAuthToken: 's3cret-${INUP_TEST_UNSET}',
        npmScopes: { acme: { npmRegistryServer: OURS } },
      }),
    },
    {
      name: 'Yarn: a login in base64',
      files: yarn({
        npmRegistryServer: THEIRS,
        npmAuthIdent: 'dXNlcjpzM2NyZXQ=',
        npmScopes: { acme: { npmRegistryServer: OURS } },
      }),
      others: LOGIN,
    },
    {
      name: 'Yarn: a token of the user goes to the address it is written for',
      files: yarn(
        { npmRegistryServer: THEIRS, npmScopes: { acme: { npmRegistryServer: OURS } } },
        {
          npmRegistries: {
            '//npm.company.example/ours': { npmAuthToken: 's3cret-1' },
            '//npm.company.example': { npmAuthToken: 's3cret-2' },
            'not an address': { npmAuthToken: 's3cret-3' },
          },
        }
      ),
      scope: 'Bearer s3cret-1',
    },
    {
      name: 'Yarn: a token of the user does not go to a registry that the project chose',
      files: yarn(
        { npmRegistryServer: THEIRS, npmScopes: { acme: { npmRegistryServer: OURS } } },
        { npmAuthToken: 's3cret-2', npmScopes: { acme: { npmAuthToken: 's3cret-1' } } }
      ),
    },
    {
      name: 'Yarn: YARN_NPM_AUTH_TOKEN goes to the default registry',
      files: yarn({
        npmRegistryServer: THEIRS,
        npmScopes: { acme: { npmRegistryServer: OURS } },
      }),
      env: { YARN_NPM_AUTH_TOKEN: 's3cret-2' },
      others: 'Bearer s3cret-2',
    },
    {
      name: 'Yarn: so does YARN_NPM_AUTH_IDENT',
      files: yarn({
        npmRegistryServer: THEIRS,
        npmScopes: { acme: { npmRegistryServer: OURS } },
      }),
      env: { YARN_NPM_AUTH_IDENT: 'user:s3cret' },
      others: LOGIN,
    },
    {
      name: 'Bun: each token to the registry beside it',
      files: bun(
        `registry = { url = "${THEIRS}", username = "user", password = "$INUP_TEST_TOKEN" }\n[install.scopes]\nacme = { url = "${OURS}", token = "s3cret-1" }`
      ),
      env: { INUP_TEST_TOKEN: 's3cret' },
      scope: 'Bearer s3cret-1',
      others: LOGIN,
    },
    {
      name: 'Bun: a token of the user does not go to a registry that the project chose',
      files: bun(
        `registry = "${THEIRS}"\nscopes.acme = { url = "${OURS}", token = "$INUP_TEST_UNSET" }`,
        'registry.token = "s3cret-2"\nscopes.acme = { token = "s3cret-1" }'
      ),
    },
    {
      name: 'Bun: BUN_CONFIG_TOKEN goes to the default registry',
      files: bun(`registry = "${THEIRS}"\nscopes.acme = "${OURS}"`),
      env: { BUN_CONFIG_TOKEN: 's3cret-2' },
      others: 'Bearer s3cret-2',
    },
    {
      name: 'npm: a login in the address of a registry',
      files: {
        'app/.npmrc': `registry=${THEIRS}\n@acme:registry=${OURS.replace('//', '//user:s3cret@')}`,
      },
      scope: LOGIN,
    },
  ])('$name', async ({ files: { packageManager, ...files }, env, scope, others }) => {
    await run({ files: { 'app/package.json': { ...APP, packageManager }, ...files }, env })

    expect(credentials()).toEqual({
      'npm.company.example/ours': [scope],
      'npm.company.example/theirs': [others],
    })
    expect([...stdout, ...stderr].join('\n')).not.toMatch(SECRETS)
  })

  it('two tokens for one registry are not mixed, not in the security audit either', async () => {
    await run({
      files: {
        'app/package.json': { ...APP, packageManager: 'yarn@4.19.0' },
        'app/.yarnrc.yml': JSON.stringify({
          npmRegistryServer: OURS,
          npmAuthToken: 's3cret-2',
          npmScopes: { acme: { npmRegistryServer: OURS, npmAuthToken: 's3cret-1' } },
        }),
      },
    })

    const sent = registries.requests.map(({ method, headers }) => [method, headers.authorization])
    expect(sent.sort()).toEqual([
      ['GET', 'Bearer s3cret-1'],
      ['GET', 'Bearer s3cret-2'],
      ['POST', 'Bearer s3cret-1'],
      ['POST', 'Bearer s3cret-2'],
    ])
  })

  it('a registry that cannot be used is named without its login', async () => {
    await run({
      files: {
        'app/package.json': { ...APP, packageManager: 'yarn@4.19.0' },
        'app/.yarnrc.yml': JSON.stringify({ npmRegistryServer: 'ftp://user:s3cret@host/' }),
        'home/.yarnrc.yml': 'npmAuthToken: "s3cret\n',
      },
    })

    expect(registries.requests).toEqual([])
    expect(stderr.join('\n')).toContain('is not a web address')
    expect(stderr.join('\n')).toContain('it is not valid YAML')
    expect([...stdout, ...stderr].join('\n')).not.toMatch(SECRETS)
  })
})
