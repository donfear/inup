// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what .npmrc files hold
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { recordRegistries } from '../helpers/registry-recorder'

/**
 * Which registry may learn which package name, one configuration per row.
 *
 * Real chain, `.npmrc` files included: `runCli` over real HTTP, with every request, whatever its
 * host, answered and written down by one local server. The project declares `@acme/secret` and
 * `tools`; each row names all registries that hear of either one, from a lookup or from the security
 * audit. What the rows about package managers expect is what npm 10 and 12, pnpm 10, 11 and 12, Bun
 * 1.5 and Yarn 1 did with the same files. Where they send a name to a registry without knowing that it
 * is the right one, inup asks nobody and says why. Two things are not from them: Yarn 2 and newer read
 * no `.npmrc` at all, and `pnpm install` of version 10 skips a project that its workspace does not
 * list. With `--ignore-workspace` it installs it and ignores the root's `.npmrc`, as inup does.
 */

const COMPANY = 'https://npm.company.example/'
const ROOT = 'https://root.example/npm/'
const MEMBER = 'https://member.example/'
const OUTER = 'https://outer.example/'
const PUBLIC = 'https://registry.npmjs.org/'

const WINDOWS = process.platform === 'win32'
const NODE_PREFIX = WINDOWS ? 'node/bin' : 'node'

const BOTH = ['@acme/secret', 'tools']
const APP = { name: 'app', dependencies: { '@acme/secret': '^1.0.0', tools: '^1.0.0' } }
const NPM_WORKSPACE = { private: true, workspaces: ['packages/*'] }
const PNPM_WORKSPACE = 'packages:\n  - packages/*\n'

interface Row {
  name: string
  /** `home/` is the user's folder, `node/` where Node.js and npm are installed. */
  files: Record<string, string | object>
  /** Where inup is started. */
  dir?: string
  env?: Record<string, string>
  packageManager?: string
  /** Every registry that was asked something, with the names it was asked about. */
  asked: Record<string, string[]>
  /** What the run says about the npm config, `<root>` standing for the folder of the test. */
  warns?: string[]
}

const NO_DEFAULT = 'so packages without a registry of their own scope are not looked up'
const NO_ACME = 'so @acme packages are not looked up'
const VERSION = '"packageManager" in package.json can say which version it is'
const IGNORED = {
  warns: [
    '<root>/work/packages/app/.npmrc is ignored: in a workspace, only the .npmrc of the root counts',
  ],
}

/** A project on its own. */
const project = (
  name: string,
  npmrc: string,
  user: string,
  asked: Row['asked'],
  rest: Partial<Row> = {}
): Row => ({
  name,
  files: { 'app/package.json': APP, 'app/.npmrc': npmrc, 'home/.npmrc': user, ...rest.files },
  asked,
  ...(rest.env && { env: rest.env }),
  ...(rest.warns && { warns: rest.warns }),
})

/** A member of a workspace, whose user has a company registry. */
const member = (
  name: string,
  files: Row['files'],
  asked: Row['asked'],
  rest: Partial<Row> = {}
): Row => ({
  name,
  dir: 'work/packages/app',
  files: { 'work/packages/app/package.json': APP, 'home/.npmrc': `registry=${COMPANY}`, ...files },
  asked,
  ...rest,
})

const ROWS: Record<string, Row[]> = {
  'one project': [
    project('no config at all', '', '', { [PUBLIC]: BOTH }),
    project('a registry for the scope', `@acme:registry=${COMPANY}`, '', {
      [COMPANY]: ['@acme/secret'],
      [PUBLIC]: ['tools'],
    }),
    project('a default registry of the user', '', `registry=${COMPANY}`, { [COMPANY]: BOTH }),
    project(
      'the scope of the user, the default of the project',
      `registry=${OUTER}`,
      `@acme:registry=${COMPANY}`,
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    project(
      'an address from a variable',
      '@acme:registry=${INUP_TEST_URL}',
      '',
      {
        [COMPANY]: ['@acme/secret'],
        [PUBLIC]: ['tools'],
      },
      { env: { INUP_TEST_URL: COMPANY } }
    ),
  ],

  'an address that is not usable: nobody is asked': [
    project(
      'the default registry, from a variable that is not set',
      'registry=${INUP_TEST_UNSET}',
      `registry=${COMPANY}`,
      {},
      {
        warns: [
          `registry in <root>/app/.npmrc uses \${INUP_TEST_UNSET}, which is not set, ${NO_DEFAULT}`,
        ],
      }
    ),
    project(
      'the same, while the scope has a registry of its own',
      'registry=${INUP_TEST_UNSET}',
      `@acme:registry=${COMPANY}`,
      { [COMPANY]: ['@acme/secret'] },
      {
        warns: [
          `registry in <root>/app/.npmrc uses \${INUP_TEST_UNSET}, which is not set, ${NO_DEFAULT}`,
        ],
      }
    ),
    project(
      'the registry of a scope, from a variable that is not set',
      '@acme:registry=${INUP_TEST_UNSET}',
      `registry=${COMPANY}`,
      { [COMPANY]: ['tools'] },
      {
        warns: [
          `@acme:registry in <root>/app/.npmrc uses \${INUP_TEST_UNSET}, which is not set, ${NO_ACME}`,
        ],
      }
    ),
    project(
      'the registry of a scope, from a variable that is empty',
      '@acme:registry=${INUP_TEST_URL}',
      '',
      { [PUBLIC]: ['tools'] },
      {
        env: { INUP_TEST_URL: '' },
        warns: [`@acme:registry in <root>/app/.npmrc is empty, ${NO_ACME}`],
      }
    ),
    project(
      'the default registry, from a variable that is empty',
      'registry=${INUP_TEST_URL}',
      `registry=${COMPANY}`,
      {},
      {
        env: { INUP_TEST_URL: '' },
        warns: [`registry in <root>/app/.npmrc is empty, ${NO_DEFAULT}`],
      }
    ),
    project(
      'a line `registry` without a value',
      'registry',
      `registry=${COMPANY}`,
      {},
      {
        warns: [`registry in <root>/app/.npmrc is empty, ${NO_DEFAULT}`],
      }
    ),
    project(
      'a line `@acme:registry` without a value',
      '@acme:registry',
      '',
      { [PUBLIC]: ['tools'] },
      {
        warns: [`@acme:registry in <root>/app/.npmrc is empty, ${NO_ACME}`],
      }
    ),
    project(
      'an address without https://',
      '@acme:registry=npm.acme.example:8080',
      '',
      { [PUBLIC]: ['tools'] },
      {
        warns: [`@acme:registry in <root>/app/.npmrc is not a web address, ${NO_ACME}`],
      }
    ),
    project(
      'a scope from a variable that is not set',
      '@${INUP_TEST_UNSET}:registry=https://npm.acme.example/',
      '',
      { [PUBLIC]: ['tools'] },
      {
        warns: [
          'a scope in <root>/app/.npmrc uses ${INUP_TEST_UNSET}, which is not set, so scoped packages without a registry of their own are not looked up',
        ],
      }
    ),
  ],

  'a file with one bad line: the rest of it still counts': [
    project(
      'a token from a variable that is not set',
      `@acme:registry=${COMPANY}\n//npm.company.example/:_authToken=\${INUP_TEST_UNSET}`,
      '',
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] }
    ),
    project(
      'a cache folder from a variable that is not set',
      `cache=\${INUP_TEST_UNSET}/.npm\n@acme:registry=${COMPANY}`,
      '',
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] }
    ),
    project(
      'the same as `npm run` and `npx` pass it on',
      `@acme:registry=${COMPANY}`,
      '',
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
      { env: { npm_config_cache: '${INUP_TEST_UNSET}/.npm' } }
    ),
    project(
      'a tokenHelper with a variable',
      '',
      `//npm.company.example/:tokenHelper=\${HOME}/token\n@acme:registry=${COMPANY}`,
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] }
    ),
    project(
      'a token with bad quotes',
      `//npm.company.example/:_authToken="ab\\xc"\n@acme:registry=${COMPANY}`,
      '',
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] }
    ),
    project('a cafile that is a folder', `cafile=.\n@acme:registry=${COMPANY}`, '', {
      [COMPANY]: ['@acme/secret'],
      [PUBLIC]: ['tools'],
    }),
    project('a byte order mark', `\uFEFF@acme:registry=${COMPANY}`, '', {
      [COMPANY]: ['@acme/secret'],
      [PUBLIC]: ['tools'],
    }),
    {
      name: 'an .npmrc that is a folder counts as none',
      files: { 'app/package.json': APP, 'app/.npmrc/x': '', 'home/.npmrc': `registry=${COMPANY}` },
      asked: { [COMPANY]: BOTH },
    },
  ],

  'a file that cannot be read: nobody is asked': [
    project(
      'an .npmrc saved as UTF-16',
      '@\0a\0',
      `registry=${COMPANY}`,
      {},
      {
        warns: [
          'could not read <root>/app/.npmrc (it is not UTF-8 text), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    member(
      'a pnpm-workspace.yaml with a mistake',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': 'packages: ["packages/*\n',
        'work/.npmrc': `registry=${ROOT}`,
      },
      {},
      {
        warns: [
          'could not read <root>/work/pnpm-workspace.yaml (it is not valid YAML), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    member(
      'a package.json with a merge conflict in a folder above',
      {
        'work/package.json': '{ "workspaces": ["packages/*"], <<<<<<<',
        'work/.npmrc': `registry=${ROOT}`,
      },
      {},
      {
        warns: [
          'could not read <root>/work/package.json (it is not valid JSON), so packages whose registry it may name are not looked up',
        ],
      }
    ),
  ],

  'a member of a workspace: the .npmrc of the root counts': [
    member(
      'npm',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/package-lock.json': '{}',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'Bun',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/bun.lock': '{}',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'pnpm',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/pnpm-lock.yaml': '',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'Yarn 2 and newer',
      {
        'work/package.json': { ...NPM_WORKSPACE, packageManager: 'yarn@4.19.0' },
        'work/yarn.lock': '',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'pnpm, with neither a lockfile nor `packageManager`',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'the same with --package-manager',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH },
      { packageManager: 'pnpm' }
    ),
    member(
      'pnpm, with a stale package-lock.json in the member',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/pnpm-lock.yaml': '',
        'work/packages/app/package-lock.json': '{}',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'a member that is a repository of its own',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/packages/app/.git/HEAD': '',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'the registry of a scope',
      { 'work/package.json': NPM_WORKSPACE, 'work/.npmrc': `@acme:registry=${ROOT}` },
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] }
    ),
    {
      ...member(
        'started at the root',
        {
          'work/package.json': NPM_WORKSPACE,
          'work/.npmrc': `registry=${ROOT}`,
          'work/packages/app/.npmrc': `registry=${MEMBER}`,
        },
        { [ROOT]: BOTH }
      ),
      dir: 'work',
    },
  ],

  'a member with an .npmrc of its own': [
    member(
      'npm ignores it',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/package-lock.json': '{}',
        'work/.npmrc': `registry=${ROOT}`,
        'work/packages/app/.npmrc': `registry=${MEMBER}`,
      },
      { [ROOT]: BOTH },
      IGNORED
    ),
    member(
      'npm ignores it when the root has none, too',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/package-lock.json': '{}',
        'work/packages/app/.npmrc': `registry=${MEMBER}`,
      },
      { [COMPANY]: BOTH },
      IGNORED
    ),
    member(
      'Bun ignores it',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/bun.lock': '{}',
        'work/.npmrc': `registry=${ROOT}`,
        'work/packages/app/.npmrc': `registry=${MEMBER}`,
      },
      { [ROOT]: BOTH },
      IGNORED
    ),
    member(
      'pnpm 11 and newer ignore it',
      {
        'work/package.json': { packageManager: 'pnpm@12.31.0' },
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/.npmrc': `registry=${ROOT}`,
        'work/packages/app/.npmrc': `registry=${MEMBER}`,
      },
      { [ROOT]: BOTH },
      IGNORED
    ),
    member(
      'pnpm 10 and older put it first',
      {
        'work/package.json': { packageManager: 'pnpm@10.28.1' },
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/.npmrc': `registry=${ROOT}\n@acme:registry=${ROOT}`,
        'work/packages/app/.npmrc': `registry=${MEMBER}`,
      },
      { [ROOT]: ['@acme/secret'], [MEMBER]: ['tools'] }
    ),
    member(
      'a pnpm of unknown version: nobody is asked where it matters',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/pnpm-lock.yaml': '',
        'work/.npmrc': `registry=${ROOT}\n@acme:registry=${ROOT}`,
        'work/packages/app/.npmrc': `registry=${MEMBER}`,
      },
      { [ROOT]: ['@acme/secret'] },
      {
        warns: [
          `which of <root>/work/.npmrc and <root>/work/packages/app/.npmrc names the registry depends on the version of pnpm, ${NO_DEFAULT}. ${VERSION}`,
        ],
      }
    ),
    member(
      'the same without an .npmrc in the root',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/packages/app/.npmrc': `@acme:registry=${MEMBER}`,
        'home/.npmrc': '',
      },
      { [PUBLIC]: ['tools'] },
      {
        warns: [
          `whether <root>/work/packages/app/.npmrc names the registry depends on the version of pnpm, ${NO_ACME}. ${VERSION}`,
        ],
      }
    ),
    member(
      'Yarn 1 puts it first, and the user before the root',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/yarn.lock': '# yarn lockfile v1\n',
        'work/.npmrc': `registry=${ROOT}\n@acme:registry=${ROOT}`,
        'work/packages/app/.npmrc': '',
      },
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] }
    ),
  ],

  'a project inside a workspace that does not list it: the .npmrc of the root does not count': [
    {
      ...member(
        'a separate repository',
        {
          'work/package.json': NPM_WORKSPACE,
          'work/package-lock.json': '{}',
          'work/.npmrc': `registry=${PUBLIC}`,
          'work/examples/r/package.json': APP,
          'work/examples/r/.git/HEAD': '',
        },
        { [COMPANY]: BOTH }
      ),
      dir: 'work/examples/r',
    },
    {
      ...member(
        'the same with another registry outside',
        {
          'work/package.json': {},
          'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
          'work/pnpm-lock.yaml': '',
          'work/.npmrc': `registry=${OUTER}\n//outer.example/:_authToken=t`,
          'work/examples/r/package.json': APP,
          'work/examples/r/.git/HEAD': '',
        },
        { [COMPANY]: BOTH }
      ),
      dir: 'work/examples/r',
    },
    {
      ...member(
        'with an .npmrc of its own',
        {
          'work/package.json': NPM_WORKSPACE,
          'work/.npmrc': `registry=${OUTER}`,
          'work/examples/r/package.json': APP,
          'work/examples/r/.npmrc': `@acme:registry=${MEMBER}`,
        },
        { [MEMBER]: ['@acme/secret'], [COMPANY]: ['tools'] }
      ),
      dir: 'work/examples/r',
    },
    member(
      'excluded with !',
      {
        'work/package.json': { workspaces: ['packages/*', '!packages/app'] },
        'work/.npmrc': `registry=${OUTER}`,
      },
      { [COMPANY]: BOTH }
    ),
    member(
      'a pnpm-workspace.yaml with settings only',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': 'nodeLinker: hoisted\n',
        'work/.npmrc': `registry=${OUTER}`,
      },
      { [COMPANY]: BOTH }
    ),
    member(
      'no workspace at all',
      { 'work/package.json': {}, 'work/.npmrc': `registry=${OUTER}` },
      { [COMPANY]: BOTH }
    ),
  ],

  'the files of the user and the machine': [
    project(
      'the global npmrc',
      '',
      '',
      { [COMPANY]: BOTH },
      { files: { [`${NODE_PREFIX}/etc/npmrc`]: `registry=${COMPANY}` } }
    ),
    project(
      "npm's own npmrc",
      '',
      '',
      { [COMPANY]: BOTH },
      {
        files: {
          [`${NODE_PREFIX}${WINDOWS ? '' : '/lib'}/node_modules/npm/npmrc`]: `registry=${COMPANY}`,
        },
      }
    ),
    project(
      'npm_config_registry beats every file',
      `registry=${OUTER}`,
      '',
      { [COMPANY]: BOTH },
      { env: { NPM_CONFIG_REGISTRY: COMPANY } }
    ),
  ],
}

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
  root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-private-')))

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

function write(files: Row['files']): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
}

async function run({ files, dir = 'app', env = {}, packageManager }: Omit<Row, 'name' | 'asked'>) {
  write(files)
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  const options = { exclude: '', maxDepth: '10', json: true, native: false, packageManager }
  await runCli({ ...options, dir: join(root, dir) } as never)
  expect(registries.escaped).toEqual([])
}

/** The names each registry was asked about, by a lookup or by the audit. */
function askedNames(): Record<string, string[]> {
  const asked: Record<string, Set<string>> = {}
  for (const { method, host, path, body } of registries.requests) {
    const [, prefix, rest] =
      method === 'POST'
        ? (/^(.*\/)-\/npm\/v1\/security\/advisories\/bulk$/.exec(path) ?? [])
        : (/^(.*?\/)((?:@[^/]+\/)?[^/]+)$/.exec(path) ?? [])
    const names = method === 'POST' ? Object.keys(JSON.parse(body)) : [rest]
    const registry = `https://${host}${prefix}`
    asked[registry] ??= new Set()
    for (const name of names) asked[registry].add(name)
  }
  return Object.fromEntries(
    Object.entries(asked).map(([registry, names]) => [registry, [...names].sort()])
  )
}

const configWarnings = () =>
  stderr
    .filter((line) => line.startsWith('Warning: npm config:'))
    .map((line) => line.replaceAll(root, '<root>').replaceAll('\\', '/'))

for (const [group, rows] of Object.entries(ROWS)) {
  describe(group, () => {
    it.each(rows)('$name', async (row) => {
      await run(row)

      expect(askedNames()).toEqual(row.asked)
      expect(configWarnings()).toEqual(
        (row.warns ?? []).map((text) => `Warning: npm config: ${text}`)
      )

      // A name that nobody was asked about is reported as that, and not as up to date.
      const report = JSON.parse(stdout.join(''))
      const names = (list: { name: string }[]) => list.map(({ name }) => name)
      const known = Object.values(row.asked).flat()
      expect(names(report.outdated).sort()).toEqual(BOTH.filter((name) => known.includes(name)))
      expect(names(report.failed).sort()).toEqual(BOTH.filter((name) => !known.includes(name)))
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
