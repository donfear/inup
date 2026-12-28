// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what .npmrc files hold
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import type { RecordedRequest } from '../helpers/registry-recorder'

/**
 * Which registry may learn which package name, one configuration per row.
 *
 * The project declares `@acme/secret` and `tools`; each row names all registries that hear of either
 * one, from a lookup or from the security audit. What the rows about package managers expect is what
 * npm 10 and 12, pnpm 9 to 12, Bun 1.5 and Yarn 1 did with the same files. Where they send a name to
 * a registry without knowing that it is the right one, inup asks nobody and says why. One thing is
 * not from them: Yarn 2 and newer read no `.npmrc` at all. In a project that its workspace does not
 * list, `pnpm install` of version 9 and 10 does nothing, so there it is what `pnpm add` and
 * `pnpm update` did.
 */

const COMPANY = 'https://npm.company.example/'
const ROOT = 'https://root.example/npm/'
const MEMBER = 'https://member.example/'
const OUTER = 'https://outer.example/'
const PUBLIC = 'https://registry.npmjs.org/'

const WINDOWS = process.platform === 'win32'
// Windows has no such permissions, and root may read everything.
const CAN_LOCK = !WINDOWS && process.getuid?.() !== 0
const NODE_PREFIX = WINDOWS ? 'node/bin' : 'node'

export const BOTH = ['@acme/secret', 'tools']
export const APP = { name: 'app', dependencies: { '@acme/secret': '^1.0.0', tools: '^1.0.0' } }
const NPM_WORKSPACE = { private: true, workspaces: ['packages/*'] }
const PNPM_WORKSPACE = 'packages:\n  - packages/*\n'

export interface Row {
  name: string
  /** `home/` is the user's folder, `node/` where Node.js and npm are installed. */
  files: Record<string, string | object>
  /** Files that nobody may read. */
  locked?: string[]
  /** Symbolic links, and what they point to. */
  links?: Record<string, string>
  /** The project that inup is told to scan. */
  dir?: string
  /** Where inup is started, when that is another folder. */
  cwd?: string
  /** `<root>` stands for the folder of the test. */
  env?: Record<string, string>
  packageManager?: string
  /** Every registry that was asked something, with the names it was asked about. */
  asked: Record<string, string[]>
  /** What inup says about the npm config, `<root>` standing for the folder of the test. */
  warns?: string[]
}

const NO_DEFAULT = 'so packages without a registry of their own scope are not looked up'
const NO_ACME = 'so @acme packages are not looked up'
const VERSION = '"packageManager" in package.json can say which version it is'
const YARN_1 = 'yarn/1.22.22 npm/? node/v24.7.0 linux x64'
const PNPM_10 = 'pnpm/10.34.10 npm/? node/v24.7.0 linux x64'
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
  ...(rest.locked && { locked: rest.locked }),
  ...(rest.links && { links: rest.links }),
  ...(rest.cwd && { cwd: rest.cwd }),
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

export const ROWS: Record<string, Row[]> = {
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

  'started by a package manager, which passes on its settings': [
    project(
      "`yarn run` of Yarn 1 passes on Yarn's default, whatever the project says",
      `registry=${COMPANY}`,
      '',
      { [COMPANY]: BOTH },
      {
        env: {
          npm_config_registry: 'https://registry.yarnpkg.com',
          npm_config_user_agent: YARN_1,
        },
      }
    ),
    project(
      'the same with the registry of the user',
      '',
      `registry=${COMPANY}`,
      { [COMPANY]: BOTH },
      {
        env: {
          npm_config_registry: 'https://registry.yarnpkg.com',
          npm_config_user_agent: YARN_1,
        },
      }
    ),
    project(
      '`pnpm run` in a script that Yarn 1 runs',
      `registry=${COMPANY}`,
      '',
      { [COMPANY]: BOTH },
      {
        env: {
          npm_config_registry: 'https://registry.yarnpkg.com',
          npm_config_user_agent: PNPM_10,
        },
      }
    ),
    project(
      '`yarn run` passes on a registry that somebody chose in .yarnrc',
      '',
      '',
      { [COMPANY]: BOTH },
      { env: { npm_config_registry: COMPANY, npm_config_user_agent: YARN_1 } }
    ),
    project(
      '`pnpm run` of pnpm 10 passes on the default where it dropped the file for one bad line',
      `registry=${COMPANY}\ncache=\${INUP_TEST_UNSET}`,
      '',
      { [COMPANY]: BOTH },
      { env: { npm_config_registry: PUBLIC, npm_config_user_agent: PNPM_10 } }
    ),
    project(
      'the public registry, chosen by the user for one run',
      `registry=${COMPANY}`,
      '',
      { [PUBLIC]: BOTH },
      { env: { npm_config_registry: PUBLIC } }
    ),
    project(
      'a variable for a scope, in capital letters',
      '',
      '',
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
      { env: { 'NPM_CONFIG_@ACME:REGISTRY': COMPANY } }
    ),
    project(
      'an empty variable counts as none',
      '',
      `registry=${COMPANY}`,
      { [COMPANY]: BOTH },
      { env: { npm_config_registry: '', npm_config_userconfig: '' } }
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
    ...(CAN_LOCK
      ? [
          project(
            'an .npmrc that nobody may read',
            `registry=${COMPANY}`,
            `registry=${OUTER}`,
            {},
            {
              locked: ['app/.npmrc'],
              warns: [
                'could not read <root>/app/.npmrc (EACCES), so packages whose registry it may name are not looked up',
              ],
            }
          ),
        ]
      : []),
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
          `which of <root>/home/.npmrc and <root>/work/.npmrc names the registry depends on <root>/work/package.json, which could not be read (it is not valid JSON), ${NO_DEFAULT}`,
        ],
      }
    ),
    member(
      'the same twice, where only the farther folder names another registry',
      {
        'package.json': '{',
        '.npmrc': `registry=${OUTER}`,
        'work/package.json': '{',
        'work/.npmrc': `registry=${COMPANY}`,
      },
      {},
      {
        warns: [
          `which of <root>/home/.npmrc and <root>/.npmrc names the registry depends on <root>/package.json, which could not be read (it is not valid JSON), ${NO_DEFAULT}`,
        ],
      }
    ),
    ...(CAN_LOCK
      ? [
          member(
            'the same with an .npmrc beside it that nobody may read',
            { 'work/package.json': '{', 'work/.npmrc': '' },
            {},
            {
              locked: ['work/.npmrc'],
              warns: [
                'could not read <root>/work/.npmrc (EACCES), so packages whose registry it may name are not looked up',
              ],
            }
          ),
        ]
      : []),
    member(
      'the same with another default, while the scope is clear',
      {
        'work/package.json': '',
        'work/.npmrc': `registry=${ROOT}`,
        'home/.npmrc': `@acme:registry=${COMPANY}`,
      },
      { [COMPANY]: ['@acme/secret'] },
      {
        warns: [
          `whether <root>/work/.npmrc names the registry depends on <root>/work/package.json, which could not be read (it is not valid JSON), ${NO_DEFAULT}`,
        ],
      }
    ),
  ],

  'a file that cannot be read, and that no registry depends on': [
    member(
      'an empty package.json in a folder above',
      { 'work/package.json': '', 'package.json': '{ "name": ' },
      { [COMPANY]: BOTH }
    ),
    member(
      'the same, below it a project with a registry',
      { 'work/package.json': '', 'work/packages/app/.npmrc': `registry=${MEMBER}` },
      { [MEMBER]: BOTH }
    ),
    member(
      "a broken package.json in the user's folder",
      {
        'home/package.json': '',
        'home/app/package.json': APP,
        'home/app/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH },
      { dir: 'home/app' }
    ),
    member(
      'a broken package.json in a folder above, for pnpm',
      {
        'work/package.json': '{',
        'work/.npmrc': `registry=${OUTER}`,
        'work/packages/app/pnpm-lock.yaml': '',
      },
      { [COMPANY]: BOTH }
    ),
    member(
      'a broken pnpm-workspace.yaml in a folder above, for npm',
      {
        'work/pnpm-workspace.yaml': 'packages: [',
        'work/.npmrc': `registry=${OUTER}`,
        'work/packages/app/package-lock.json': '{}',
      },
      { [COMPANY]: BOTH }
    ),
    ...(CAN_LOCK
      ? [
          project(
            'a yarn.lock that nobody may read',
            '',
            `registry=${COMPANY}`,
            { [COMPANY]: BOTH },
            { files: { 'app/yarn.lock': '' }, locked: ['app/yarn.lock'] }
          ),
        ]
      : []),
    project(
      'a yarn.lock with a NUL byte',
      '',
      `registry=${COMPANY}`,
      { [COMPANY]: BOTH },
      {
        files: { 'app/yarn.lock': '\0' },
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
      'npm, chosen with --package-manager, where the files are those of pnpm',
      {
        'work/package.json': {},
        'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
        'work/pnpm-lock.yaml': '',
        'work/.npmrc': `registry=${ROOT}`,
        'work/packages/app/.npmrc': `@acme:registry=${MEMBER}`,
      },
      { [MEMBER]: ['@acme/secret'], [COMPANY]: ['tools'] },
      { packageManager: 'npm' }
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
    member(
      'npm, inside a workspace of pnpm that lists it, too',
      {
        'pnpm-workspace.yaml': 'packages:\n  - work/**\n',
        '.npmrc': `registry=${OUTER}`,
        'work/package.json': NPM_WORKSPACE,
        'work/package-lock.json': '{}',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'started through a link to it',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH },
      { links: { link: 'work/packages/app' }, dir: 'link' }
    ),
    ...(existsSync(import.meta.filename.toUpperCase())
      ? [
          member(
            'started with its name in the wrong case',
            {
              'work/package.json': NPM_WORKSPACE,
              'work/.npmrc': `registry=${ROOT}`,
            },
            { [ROOT]: BOTH },
            { dir: 'WORK/Packages/App' }
          ),
        ]
      : []),
    member(
      'npm and Bun, listed again after an exclusion',
      {
        'work/package.json': { workspaces: ['packages/*', '!packages/app', 'packages/app'] },
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
    ),
    member(
      'npm and Bun, with a pnpm-workspace.yaml of its own',
      {
        'work/package.json': NPM_WORKSPACE,
        'work/package-lock.json': '{}',
        'work/packages/app/pnpm-workspace.yaml': 'nodeLinker: hoisted\n',
        'work/.npmrc': `registry=${ROOT}`,
      },
      { [ROOT]: BOTH }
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
        'work/package.json': { packageManager: 'pnpm@11.0.0' },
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

  'a project inside a workspace that does not list it: the .npmrc of the root does not count, except in pnpm 10 and older':
    [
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
            'work/examples/r/package.json': { ...APP, packageManager: 'pnpm@11.0.0' },
            'work/examples/r/.git/HEAD': '',
          },
          { [COMPANY]: BOTH }
        ),
        dir: 'work/examples/r',
      },
      {
        ...member(
          'pnpm 10',
          {
            'work/package.json': { packageManager: 'pnpm@10.34.10' },
            'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
            'work/.npmrc': `registry=${OUTER}\n@acme:registry=${ROOT}`,
            'work/examples/r/package.json': APP,
            'work/examples/r/.npmrc': `registry=${MEMBER}`,
          },
          { [ROOT]: ['@acme/secret'], [MEMBER]: ['tools'] }
        ),
        dir: 'work/examples/r',
      },
      {
        ...member(
          'a pnpm of unknown version: nobody is asked where it matters',
          {
            'work/package.json': {},
            'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
            'work/pnpm-lock.yaml': '',
            'work/.npmrc': `@acme:registry=${ROOT}`,
            'work/examples/r/package.json': APP,
          },
          { [COMPANY]: ['tools'] },
          {
            warns: [
              `which of <root>/home/.npmrc and <root>/work/.npmrc names the registry depends on the version of pnpm, ${NO_ACME}. ${VERSION}`,
            ],
          }
        ),
        dir: 'work/examples/r',
      },
      {
        ...member(
          'a repository that does not say its package manager, below a workspace of pnpm',
          {
            'work/package.json': {},
            'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
            'work/.npmrc': `@acme:registry=${ROOT}`,
            'work/examples/r/package.json': APP,
            'work/examples/r/.git/HEAD': '',
            'home/.npmrc': '',
          },
          { [PUBLIC]: ['tools'] },
          {
            warns: [
              `whether <root>/work/.npmrc names the registry depends on the version of pnpm, ${NO_ACME}. ${VERSION}`,
            ],
          }
        ),
        dir: 'work/examples/r',
      },
      {
        ...member(
          'the same with a package-lock.json',
          {
            'work/package.json': {},
            'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
            'work/.npmrc': `@acme:registry=${ROOT}`,
            'work/examples/r/package.json': APP,
            'work/examples/r/package-lock.json': '{}',
          },
          { [COMPANY]: BOTH }
        ),
        dir: 'work/examples/r',
      },
      member(
        'pnpm does not look at "workspaces" in package.json',
        {
          'work/package.json': { ...NPM_WORKSPACE, packageManager: 'pnpm@11.0.0' },
          'work/.npmrc': `registry=${OUTER}`,
          'work/packages/app/.npmrc': `@acme:registry=${MEMBER}`,
        },
        { [MEMBER]: ['@acme/secret'], [COMPANY]: ['tools'] }
      ),
      member(
        'pnpm, listed again after an exclusion',
        {
          'work/package.json': { packageManager: 'pnpm@11.0.0' },
          'work/pnpm-workspace.yaml': JSON.stringify({
            packages: ['packages/*', '!packages/app', 'packages/app'],
          }),
          'work/.npmrc': `registry=${OUTER}`,
        },
        { [COMPANY]: BOTH }
      ),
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
          'work/package.json': { packageManager: 'pnpm@11.0.0' },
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
      "npm of Homebrew: its npmrc names a prefix that is not Node.js's",
      '',
      '',
      { [COMPANY]: BOTH },
      {
        files: {
          'brew/lib/node_modules/npm/bin/npm-cli.js': '',
          [WINDOWS ? 'brew/bin/node_modules/npm/npmrc' : 'brew/lib/node_modules/npm/npmrc']:
            'prefix=${INUP_TEST_BREW}',
          'brew/etc/npmrc': `registry=${COMPANY}`,
          'brew/bin/npm.cmd': '',
          'app/node_modules/.bin/npm': '',
          'app/node_modules/.bin/npm.cmd': '',
        },
        links: { 'brew/bin/npm': 'brew/lib/node_modules/npm/bin/npm-cli.js' },
        env: {
          INUP_TEST_BREW: '<root>/brew',
          PATH: ['', '<root>/app/node_modules/.bin', '<root>/nothing', '<root>/brew/bin'].join(
            delimiter
          ),
        },
      }
    ),
    project(
      'a prefix= of the user moves the global npmrc of npm',
      '',
      `prefix=~/packages\nregistry=${COMPANY}`,
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] },
      {
        files: {
          'home/packages/etc/npmrc': `@acme:registry=${ROOT}`,
          [`${NODE_PREFIX}/etc/npmrc`]: `@acme:registry=${OUTER}`,
        },
      }
    ),
    project(
      'but not the one of pnpm 10 and Yarn 1',
      '',
      `prefix=~/packages\nregistry=${COMPANY}`,
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] },
      {
        files: {
          'app/yarn.lock': '# yarn lockfile v1\n',
          [`${NODE_PREFIX}/etc/npmrc`]: `@acme:registry=${ROOT}`,
        },
      }
    ),
    ...['userconfig', 'globalconfig'].map((name) =>
      project(
        `a relative npm_config_${name} starts from where inup is started`,
        '',
        '',
        { [COMPANY]: BOTH },
        {
          files: { 'start/conf/rc': `registry=${COMPANY}`, 'app/conf/rc': `registry=${OUTER}` },
          cwd: 'start',
          env: { [`npm_config_${name}`]: 'conf/rc' },
        }
      )
    ),
    project(
      'a relative globalconfig in the file of the user starts from the project',
      '',
      'globalconfig=conf/rc',
      { [COMPANY]: BOTH },
      {
        files: { 'start/conf/rc': `registry=${OUTER}`, 'app/conf/rc': `registry=${COMPANY}` },
        cwd: 'start',
      }
    ),
    project(
      'in npm, the project may name the global npmrc',
      'globalconfig=conf/rc',
      '',
      { [COMPANY]: BOTH },
      { files: { 'app/conf/rc': `registry=${COMPANY}` } }
    ),
    project(
      'the same when the user names another one',
      `globalconfig=conf/rc\nregistry=${COMPANY}`,
      'globalconfig=~/rc',
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] },
      {
        files: {
          'app/conf/rc': `@acme:registry=${OUTER}`,
          'home/rc': `@acme:registry=${ROOT}`,
        },
      }
    ),
    project(
      'the global npmrc of npm, which `pnpm run` of pnpm 10 passes on under another name',
      '',
      `registry=${COMPANY}`,
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] },
      {
        files: { 'machine/npmrc': `@acme:registry=${ROOT}` },
        env: {
          npm_config_globalconfig: '<root>/home/pnpm/rc',
          npm_config_npm_globalconfig: '<root>/machine/npmrc',
          npm_config_user_agent: PNPM_10,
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

/** Puts the files of a row into `root`. */
export function writeRow(
  root: string,
  { files, locked = [], links = {}, cwd = '.' }: Partial<Row>
) {
  for (const [path, content] of Object.entries(files ?? {})) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  mkdirSync(join(root, cwd), { recursive: true })
  for (const file of locked) chmodSync(join(root, file), 0)
  for (const [link, target] of Object.entries(links)) {
    symlinkSync(join(root, target), join(root, link), 'junction')
  }
}

/** The names each registry was asked about, by a lookup or by the audit. */
export function askedNames(requests: RecordedRequest[]): Row['asked'] {
  const asked: Record<string, Set<string>> = {}
  for (const { method, host, path, body } of requests) {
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

/** What a run made of a row: its report on stdout, and its lines on stderr. */
export function outcome(root: string, stdout: string, stderr: string[]) {
  const { outdated, failed } = JSON.parse(stdout)
  const names = (list: { name: string }[]) => list.map(({ name }) => name).sort()
  return {
    outdated: names(outdated),
    failed: names(failed),
    warns: stderr
      .filter((line) => line.startsWith('Warning: npm config: '))
      .map((line) => line.slice('Warning: npm config: '.length))
      .map((line) => line.replaceAll(root, '<root>').replaceAll('\\', '/')),
  }
}

/** A name that nobody was asked about is reported as that, and not as up to date. */
export function expectedOutcome({ asked, warns = [] }: Row) {
  const known = Object.values(asked).flat()
  return {
    outdated: BOTH.filter((name) => known.includes(name)),
    failed: BOTH.filter((name) => !known.includes(name)),
    warns,
  }
}
