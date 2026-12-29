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
  answersOf,
  askedNames,
  expectedOutcome,
  NODE_PREFIX,
  outcome,
  ROWS,
  type Row,
  unsignedRegistries,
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
  registries.answerWith()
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
      registries.answerWith(answersOf(row))
      await run(row)

      expect(askedNames(registries.requests)).toEqual(row.asked)
      expect(outcome(root, stdout.join(''), stderr)).toEqual(expectedOutcome(row))
      if (row.secret) expect([...stdout, ...stderr].join('\n')).not.toContain(row.secret)
      if (row.unsigned) expect(unsignedRegistries(registries.requests)).toEqual(row.unsigned)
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

  it.each<{ name: string; packageManager: string; file: string; env?: Row['env'] }>([
    { name: 'auth.ini', packageManager: 'pnpm@12.31.0', file: 'xdg/pnpm/auth.ini' },
    { name: 'the global rc', packageManager: 'pnpm@10.34.10', file: 'xdg/pnpm/rc' },
  ])('a token in $name of pnpm goes to the registry it is written for', async (row) => {
    await run({
      files: {
        'app/package.json': { packageManager: row.packageManager, ...APP },
        [row.file]:
          'registry=https://npm.company.example/ours/\n//npm.company.example/ours/:_authToken=made-up',
      },
      env: { XDG_CONFIG_HOME: '<root>/xdg' },
    })

    expect(credentials()).toEqual({ 'npm.company.example/ours': ['Bearer made-up'] })
  })

  it('a token from _auth in config.yaml of pnpm beats the one in an .npmrc', async () => {
    await run({
      files: {
        'app/package.json': { packageManager: 'pnpm@12.31.0', ...APP },
        'app/.npmrc':
          'registry=https://npm.company.example/ours/\n//npm.company.example/ours/:_authToken=older',
        'xdg/pnpm/config.yaml': JSON.stringify({
          _auth: {
            'https://npm.company.example/ours/': { '@': { authToken: '${INUP_TEST_TOKEN}' } },
          },
        }),
      },
      env: { XDG_CONFIG_HOME: '<root>/xdg', INUP_TEST_TOKEN: 'made-up' },
    })

    expect(credentials()).toEqual({ 'npm.company.example/ours': ['Bearer made-up'] })
  })

  it('a token in a pnpm_config_ variable goes to the address in its name', async () => {
    await run({
      files: {
        'app/package.json': { packageManager: 'pnpm@12.31.0', ...APP },
        'app/.npmrc': 'registry=https://npm.company.example/ours/',
      },
      env: { 'pnpm_config_//npm.company.example/ours/:_authToken': 'made-up' },
    })

    expect(credentials()).toEqual({ 'npm.company.example/ours': ['Bearer made-up'] })
  })

  it('the token in the userconfig of actions/setup-node goes to its registry, without packageManager', async () => {
    await run({
      files: {
        'app/package.json': APP,
        'runner/.npmrc':
          '//npm.company.example/:_authToken=${NODE_AUTH_TOKEN}\n@acme:registry=https://npm.company.example/\nalways-auth=false',
      },
      env: { NPM_CONFIG_USERCONFIG: '<root>/runner/.npmrc', NODE_AUTH_TOKEN: 'made-up' },
      packageManager: 'pnpm',
    })

    const sent = registries.requests.map(({ host, headers }) => [host, headers.authorization])
    expect(new Set(sent.map(String))).toEqual(
      new Set(['npm.company.example,Bearer made-up', 'registry.npmjs.org,'])
    )
  })

  it('a token from _auth for a scope does not go along with a package outside it', async () => {
    await run({
      files: {
        'app/package.json': { packageManager: 'pnpm@12.31.0', ...APP },
        'app/.npmrc': 'registry=https://npm.company.example/',
        'xdg/pnpm/config.yaml': JSON.stringify({
          _auth: { 'https://npm.company.example/': { '@acme': { authToken: 'made-up' } } },
        }),
      },
      env: { XDG_CONFIG_HOME: '<root>/xdg' },
    })

    const sent = registries.requests.filter(({ path }) => !path.startsWith('/-/'))
    const byName = Object.fromEntries(
      sent.map(({ path, headers }) => [decodeURIComponent(path.slice(1)), headers.authorization])
    )
    expect(byName).toEqual({ '@acme/secret': 'Bearer made-up', tools: undefined })
  })

  // A relative path in a variable is one from where the command was started, one in config.yaml
  // from the project.
  it.each<{ name: string; files: Row['files']; env: Row['env']; here: string; there: string }>([
    {
      name: 'pnpm_config_npmrc_auth_file',
      files: {},
      env: { pnpm_config_npmrc_auth_file: 'other.npmrc' },
      here: 'here',
      there: 'app',
    },
    {
      name: 'npmrcAuthFile in config.yaml',
      files: { 'xdg/pnpm/config.yaml': 'npmrcAuthFile: other.npmrc\n' },
      env: { XDG_CONFIG_HOME: '<root>/xdg' },
      here: 'app',
      there: 'here',
    },
  ])('a relative path in $name is taken from its own folder', async (row) => {
    await run({
      cwd: 'here',
      files: {
        'app/package.json': { packageManager: 'pnpm@12.31.0', ...APP },
        [`${row.here}/other.npmrc`]: 'registry=https://npm.company.example/',
        [`${row.there}/other.npmrc`]: 'registry=https://root.example/',
        ...row.files,
      },
      env: row.env,
    })

    expect(new Set(registries.requests.map(({ host }) => host))).toEqual(
      new Set(['npm.company.example'])
    )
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
      name: 'Bun: so does NPM_CONFIG_TOKEN',
      files: bun(`registry = "${THEIRS}"\nscopes.acme = "${OURS}"`),
      env: { NPM_CONFIG_TOKEN: 's3cret-2' },
      others: 'Bearer s3cret-2',
    },
    {
      name: 'pnpm: a token in a variable that names its address beats the one in a file',
      files: {
        packageManager: 'pnpm@12.31.0',
        'app/.npmrc': `registry=${THEIRS}\n@acme:registry=${OURS}`,
        'home/.npmrc': '//npm.company.example/ours/:_authToken=s3cret-3',
      },
      env: { 'npm_config_//npm.company.example/ours/:_authToken': 's3cret-1' },
      scope: 'Bearer s3cret-1',
    },
    {
      name: 'Yarn 1: a login in the address, with a sign that an address cannot have',
      files: {
        packageManager: 'yarn@1.22.22',
        'app/.yarnrc': `registry "${THEIRS.replace('//', '//user:s3cret%40@')}"\n"@acme:registry" "${OURS}"\n`,
      },
      others: `Basic ${Buffer.from('user:s3cret@').toString('base64')}`,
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

  describe('an _auth without an address', () => {
    const AUTH = `_auth=${LOGIN.slice('Basic '.length)}\n`

    it.each<{ name: string; packageManager: string; files: Row['files']; env?: Row['env'] }>([
      {
        name: 'a bunfig.toml, with Bun before 1.4',
        packageManager: 'bun@1.3.14',
        files: { 'app/bunfig.toml': `[install]\nregistry = "${THEIRS}"\n` },
      },
      {
        name: 'a .yarnrc',
        packageManager: 'yarn@1.22.22',
        files: { 'app/.yarnrc': `registry "${THEIRS}"\n` },
      },
      {
        name: 'the .npmrc of a folder above, with Yarn 1',
        packageManager: 'yarn@1.22.22',
        files: { '.npmrc': `registry=${THEIRS}` },
      },
      {
        name: 'npm_config_registry, with pnpm 11 and newer',
        packageManager: 'pnpm@12.31.0',
        files: {},
        env: { npm_config_registry: THEIRS },
      },
      {
        name: 'a file that the project names as the global npmrc',
        packageManager: 'npm@12.2.3',
        files: { 'app/.npmrc': 'globalconfig=./rc', 'app/rc': `registry=${THEIRS}` },
      },
    ])('of the user does not go to a registry from $name', async (row) => {
      const { packageManager, files, env } = row
      await run({
        files: { 'app/package.json': { ...APP, packageManager }, 'home/.npmrc': AUTH, ...files },
        env,
      })

      expect(credentials()).toEqual({ 'npm.company.example/theirs': [undefined] })
      expect([...stdout, ...stderr].join('\n')).not.toMatch(SECRETS)
    })

    it('of the project does not go to a registry from a variable, either', async () => {
      await run({
        files: {
          'app/package.json': { ...APP, packageManager: 'pnpm@12.31.0' },
          'app/.npmrc': AUTH,
        },
        env: { npm_config_registry: THEIRS },
      })

      expect(credentials()).toEqual({ 'npm.company.example/theirs': [undefined] })
    })

    it('of the machine does not go to the registry of the user, whose file comes first', async () => {
      await run({
        files: {
          'app/package.json': APP,
          'home/.npmrc': `registry=${THEIRS}`,
          [`${NODE_PREFIX}/etc/npmrc`]: AUTH,
        },
      })

      expect(credentials()).toEqual({ 'npm.company.example/theirs': [undefined] })
    })

    it('of a folder above does not go to a registry that only the project names', async () => {
      await run({
        files: {
          'app/package.json': { ...APP, packageManager: 'yarn@1.22.22' },
          'app/.yarnrc': `registry "${THEIRS}"\n`,
          '.npmrc': AUTH,
        },
      })

      expect(credentials()).toEqual({ 'npm.company.example/theirs': [undefined] })
    })

    // A file of the user counts in every project they open. A variable is set for one run, often by a
    // CI that has the registry in the .npmrc of the project. npm 8, pnpm up to 10.30 and Yarn 1 send
    // the login there, and tokens in variables such as YARN_NPM_AUTH_TOKEN go the same way.
    it.each<{ name: string; packageManager: string; files: Row['files'] }>([
      {
        name: 'the project',
        packageManager: 'npm@12.2.3',
        files: { 'app/.npmrc': `registry=${THEIRS}` },
      },
      {
        name: 'the project, with pnpm 11 and newer',
        packageManager: 'pnpm@12.31.0',
        files: { 'app/.npmrc': `registry=${THEIRS}` },
      },
      {
        name: 'the project, where the user has an _auth in a file',
        packageManager: 'pnpm@12.31.0',
        files: {
          'app/.npmrc': `registry=${THEIRS}`,
          'home/.npmrc': `_auth=${Buffer.from('user:s3cret-2').toString('base64')}`,
        },
      },
      {
        name: 'a .yarnrc of the project',
        packageManager: 'yarn@1.22.22',
        files: { 'app/.yarnrc': `registry "${THEIRS}"\n` },
      },
      {
        name: 'a file that the project names as the one of the user',
        packageManager: 'npm@12.2.3',
        files: { 'app/.npmrc': 'userconfig=./rc', 'app/rc': `registry=${THEIRS}` },
      },
    ])('in a variable goes to the default registry from $name', async (row) => {
      const { packageManager, files } = row
      await run({
        files: { 'app/package.json': { ...APP, packageManager }, ...files },
        env: { npm_config__auth: LOGIN.slice('Basic '.length) },
      })

      expect(credentials()).toEqual({ 'npm.company.example/theirs': [LOGIN] })
      expect([...stdout, ...stderr].join('\n')).not.toMatch(SECRETS)
    })

    it('in a variable does not go to the registry of a scope', async () => {
      await run({
        files: {
          'app/package.json': APP,
          'app/.npmrc': `registry=${OURS}\n@acme:registry=${THEIRS}`,
        },
        env: { npm_config__auth: LOGIN.slice('Basic '.length) },
      })

      expect(credentials()).toEqual({
        'npm.company.example/ours': [LOGIN],
        'npm.company.example/theirs': [undefined],
      })
    })

    it.each<{ name: string; packageManager: string; files: Row['files']; env?: Row['env'] }>([
      {
        name: 'the .yarnrc of the same user',
        packageManager: 'yarn@1.22.22',
        files: { 'home/.npmrc': AUTH, 'home/.yarnrc': `registry "${OURS}"\n` },
      },
      {
        name: 'the global npmrc',
        packageManager: 'npm@12.2.3',
        files: {
          'home/.npmrc': `${AUTH}globalconfig=~/global`,
          'home/global': `registry=${OURS}`,
        },
      },
      {
        name: 'the .npmrc of the user, for one in a variable',
        packageManager: 'pnpm@10.34.10',
        files: { 'home/.npmrc': `registry=${OURS}` },
        env: { npm_config__auth: LOGIN.slice('Basic '.length) },
      },
      {
        name: 'the yarnrc of the machine',
        packageManager: 'yarn@1.22.22',
        files: { 'home/.npmrc': AUTH, [`${NODE_PREFIX}/etc/yarnrc`]: `registry "${OURS}"\n` },
      },
      {
        name: 'the file that a variable names as the one of the user, for one in a variable',
        packageManager: 'npm@12.2.3',
        files: { 'start/rc': `registry=${OURS}` },
        env: {
          npm_config_userconfig: '<root>/start/rc',
          npm_config__auth: LOGIN.slice('Basic '.length),
        },
      },
      {
        name: 'the .npmrc in XDG_CONFIG_HOME, for one in a variable',
        packageManager: 'bun@1.5.0',
        files: { 'xdg/.npmrc': `registry=${OURS}` },
        env: { XDG_CONFIG_HOME: '<root>/xdg', npm_config__auth: LOGIN.slice('Basic '.length) },
      },
      {
        name: 'another file of the project, for the one of a project',
        packageManager: 'yarn@1.22.22',
        files: { 'app/.npmrc': AUTH, 'app/.yarnrc': `registry "${OURS}"\n` },
      },
      {
        name: 'the .npmrc of the user, for the one of a project',
        packageManager: 'npm@12.2.3',
        files: { 'app/.npmrc': AUTH, 'home/.npmrc': `registry=${OURS}` },
      },
      {
        name: 'the bunfig of the user, for the one of a project',
        packageManager: 'bun@1.3.14',
        files: {
          'app/.npmrc': AUTH,
          'home/.bunfig.toml': `[install]\nregistry = "${OURS}"\n`,
        },
      },
      {
        name: 'the same folder above',
        packageManager: 'yarn@1.22.22',
        files: { '.npmrc': AUTH, '.yarnrc': `registry "${OURS}"\n` },
      },
      {
        name: 'the .yarnrc of the user, for a folder above',
        packageManager: 'yarn@1.22.22',
        files: { '.npmrc': AUTH, 'home/.yarnrc': `registry "${OURS}"\n` },
      },
      ...['yarn@1.22.22', 'pnpm@10.34.10'].map((packageManager) => ({
        name: `the root, for a member, ${packageManager}`,
        packageManager,
        files: {
          'package.json': { private: true, workspaces: ['app'], packageManager },
          ...(packageManager.startsWith('pnpm') && { 'pnpm-workspace.yaml': 'packages: [app]\n' }),
          '.npmrc': `registry=${OURS}`,
          'app/.npmrc': AUTH,
        },
      })),
    ])('goes to the registry from $name', async ({ packageManager, files, env }) => {
      await run({ files: { 'app/package.json': { ...APP, packageManager }, ...files }, env })

      expect(credentials()).toEqual({ 'npm.company.example/ours': [LOGIN] })
    })
  })

  it('a token of Yarn that stands alone goes to the public registry, which is the default', async () => {
    await run({
      files: {
        'app/package.json': { ...APP, packageManager: 'yarn@4.19.0' },
        'app/.yarnrc.yml': 'npmAuthToken: s3cret',
      },
    })

    const sent = registries.requests.map(({ host, headers }) => [host, headers.authorization])
    expect(new Set(sent.map(String))).toEqual(new Set(['registry.npmjs.org,Bearer s3cret']))
  })

  /** Who gets which credentials when one registry serves the scope and the rest. */
  const byPackage = () =>
    Object.fromEntries(
      registries.requests
        .filter(({ method }) => method === 'GET')
        .map(({ path, headers }) => [path.split('/').at(-1), headers.authorization])
    )

  it('a token for a scope comes before a general one that is nearer', async () => {
    await run({
      files: {
        'app/package.json': { ...APP, packageManager: 'yarn@4.19.0' },
        'app/.yarnrc.yml': JSON.stringify({ npmRegistryServer: OURS, npmAuthToken: 's3cret-2' }),
        'home/.yarnrc.yml': JSON.stringify({
          npmScopes: { acme: { npmRegistryServer: OURS, npmAuthToken: 's3cret-1' } },
        }),
      },
    })

    expect(byPackage()).toEqual({ secret: 'Bearer s3cret-1', tools: 'Bearer s3cret-2' })
  })

  it('BUN_CONFIG_TOKEN does not go to a registry that Bun does not ask', async () => {
    await run({
      files: {
        'app/package.json': { ...APP, packageManager: 'bun@1.5.0' },
        [`${NODE_PREFIX}/etc/npmrc`]: `registry=${OURS}`,
      },
      env: { BUN_CONFIG_TOKEN: 's3cret' },
    })

    expect(credentials()).toEqual({ 'npm.company.example/ours': [undefined] })
  })

  it('a token of Bun for a scope without an address goes to the default registry of its file', async () => {
    await run({
      files: {
        'app/package.json': { ...APP, packageManager: 'bun@1.5.0' },
        'app/bunfig.toml': `[install]\nregistry = "${OURS}"\nscopes.acme = { token = "s3cret-1" }\n`,
      },
    })

    expect(byPackage()).toEqual({ secret: 'Bearer s3cret-1', tools: undefined })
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
