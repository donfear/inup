// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what .npmrc files hold
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import type { Answering, RecordedRequest } from '../helpers/registry-recorder'

/**
 * Which registry may learn which package name, one configuration per row.
 *
 * The project declares `@acme/secret` and `tools`; each row names all registries that hear of either
 * one, from a lookup or from the security audit. What the rows about package managers expect is what
 * npm 10 and 12, pnpm 9 to 12, Bun 1.1 to 1.5 and Yarn 1 to 4 did with the same files. Where they send
 * a name to a registry without knowing that it is the right one, inup asks nobody and says why. Three
 * things are not from them: Yarn 2 and newer read no `.npmrc` at all, pnpm 11 and newer no
 * `npm_config_registry`, and Bun no global `npmrc`. inup goes by those where the package manager would
 * ask the public registry. In a project that its workspace does not list, `pnpm install` of version 9
 * and 10 does nothing, so there it is what `pnpm add` and `pnpm update` did.
 */

const COMPANY = 'https://npm.company.example/'
const ROOT = 'https://root.example/npm/'
const MEMBER = 'https://member.example/'
const OUTER = 'https://outer.example/'
const PUBLIC = 'https://registry.npmjs.org/'

const WINDOWS = process.platform === 'win32'
// Windows has no such permissions, and root may read everything.
const CAN_LOCK = !WINDOWS && process.getuid?.() !== 0
export const NODE_PREFIX = WINDOWS ? 'node/bin' : 'node'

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
  /** The package manager would ask the public registry instead, or nobody. */
  unlikeTheTool?: boolean
  /** The package manager asks nobody, either: it stops at the same file. */
  toolStops?: boolean
  /** What inup says about the npm config, `<root>` standing for the folder of the test. */
  warns?: string[]
  /** Members of the workspace that are linked: nobody is asked, and there is nothing to report. */
  linked?: string[]
  /**
   * pnpm asks the registry for a member and links it all the same, so what it asked says nothing:
   * test/e2e/registries.mjs looks at what `pnpm install` put in place of the dependency instead,
   * `link` or the registry's version. With two entries, a newer version is published after the first
   * install and another range of the same package is raised. With one, the newer version is out
   * from the start.
   *
   * inup leaves a linked member alone in every one of these, also where pnpm does not keep it:
   * it must not write a range that the member no longer fits.
   */
  installs?: string[]
  /** Registries, by their address, that fail the audit. */
  auditFails?: string[]
  /** The addresses that the report and the warnings give for the registries of a failed audit. */
  unaudited?: string[]
  /** A part of an address that must not be printed, wherever it came from. */
  secret?: string
  /** Registries, by their address, that send every request on to another one. */
  redirects?: Record<string, string>
  /** With which status they do that. */
  redirectStatus?: number
  /** With `redirects`: the registries that got a request without credentials. */
  unsigned?: string[]
  /**
   * Without `packageManager`, the installed pnpm runs. These are the versions that
   * test/e2e/registries.mjs asks about such a row.
   */
  installed?: string[]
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

/** A project that says which version of its package manager it uses, or only which one. */
const projectOf = (
  name: string,
  packageManager: string,
  files: Row['files'],
  asked: Row['asked'],
  rest: Partial<Row> = {}
): Row => ({
  name,
  files: {
    'app/package.json': { ...APP, ...(packageManager.includes('@') && { packageManager }) },
    ...files,
  },
  asked,
  ...(!packageManager.includes('@') && { packageManager }),
  ...rest,
})

const YARN_4 = 'yarn@4.19.0'
const YARN_3 = 'yarn@3.8.7'
const PNPM_12 = 'pnpm@12.31.0'
const BUN = 'bun@1.5.0'

/** A `.yarnrc.yml` or `pnpm-workspace.yaml`: JSON is YAML, too. */
const yml = JSON.stringify
/** The `npmScopes` of a `.yarnrc.yml` with a registry for @acme. */
const yarnScope = (address: string) => ({ npmScopes: { acme: { npmRegistryServer: address } } })
const bunfig = (address: string, scope?: string) =>
  `[install]\nregistry = "${address}"\n${scope ? `[install.scopes]\nacme = "${scope}"\n` : ''}`
const XDG = { XDG_CONFIG_HOME: '<root>/xdg' }
/** Where pnpm looks for its global files unless a variable says otherwise. */
const PNPM_FOLDER =
  { darwin: 'home/Library/Preferences/pnpm', win32: 'local/pnpm/config' }[
    process.platform as string
  ] ?? 'home/.config/pnpm'
/** A registry that takes the token as a part of its address. */
const PATH_TOKEN = `${COMPANY}\${INUP_TEST_TOKEN}/npm/`
/** A registry in a `.bunfig.toml` or `bunfig.toml`, and credentials for @acme without an address. */
const BUN_SCOPE_TOKEN = `[install]\nregistry = "${COMPANY}"\nscopes.acme = { token = "made-up" }\n`

/** A file with a setting of the wrong kind, at which the package manager stops, too. */
const wrongKind = (
  packageManager: string,
  file: string,
  content: string,
  problem: string,
  rest: Partial<Row> = {}
): Row =>
  projectOf(
    `${packageManager}: ${problem}, in ${JSON.stringify(content)}`,
    packageManager,
    { [file]: content },
    {},
    {
      toolStops: true,
      warns: [
        `could not read <root>/${file} (${problem}), so packages whose registry it may name are not looked up`,
      ],
      ...rest,
    }
  )

const SECRET = '@acme/secret'
const PNPM_8 = 'pnpm@8.15.9'
const PNPM_9 = 'pnpm@9.15.9'
const PNPM_11 = 'pnpm@11.29.1'
/** What pnpm installs, and then installs again once a newer version is out. */
const STAYS = ['link', 'link']
const LEAVES = ['link', '1.9.0']
const PNPM_10_LATEST = 'pnpm@10.34.10'
const LINK_ON = 'packages:\n  - packages/*\nlinkWorkspacePackages: true\n'
const YARN_COMPANY = { npmRegistryServer: COMPANY }

/**
 * A member of a workspace that declares `tools` and, by version, `@acme/secret`, which another
 * member is. `rest.files` adds files of the project, under `work/`.
 */
const onMember = (
  name: string,
  packageManager: string,
  secret: object,
  asked: Row['asked'],
  { files, ...rest }: Partial<Row> = {}
): Row => {
  const isPnpm = packageManager.startsWith('pnpm')
  const version = packageManager.includes('@') && { packageManager }
  const root = isPnpm ? { private: true, ...version } : { ...NPM_WORKSPACE, ...version }
  // Yarn 2 and newer read no `.npmrc`.
  const yarnrc = packageManager === YARN_4 && { 'work/.yarnrc.yml': yml(YARN_COMPANY) }
  return {
    name,
    dir: 'work/packages/app',
    files: {
      'work/package.json': root,
      ...(isPnpm && { 'work/pnpm-workspace.yaml': PNPM_WORKSPACE }),
      // Yarn 1 passes over a workspace that has no version.
      'work/packages/app/package.json': { ...APP, version: '1.0.0' },
      'work/packages/secret/package.json': { name: SECRET, version: '1.0.0', ...secret },
      'home/.npmrc': `registry=${COMPANY}`,
      ...yarnrc,
      ...files,
    },
    ...(!packageManager.includes('@') && { packageManager }),
    asked,
    ...rest,
  }
}
const linkedMember = (name: string, manager: string, secret: object, rest: Partial<Row> = {}) =>
  onMember(
    name,
    manager,
    secret,
    { [COMPANY]: ['tools'] },
    {
      linked: [SECRET],
      ...(manager.startsWith('pnpm') && {
        installs: manager === PNPM_11 || manager === PNPM_12 ? STAYS : LEAVES,
      }),
      ...rest,
    }
  )
const lookedUp = (name: string, manager: string, secret: object, rest: Partial<Row> = {}) =>
  onMember(name, manager, secret, { [COMPANY]: BOTH }, rest)
const keptBack = (name: string, manager: string, secret: object, rest: Partial<Row> = {}) =>
  onMember(name, manager, secret, { [COMPANY]: ['tools'] }, rest)
/** A version that `^1.0.0` does not take. */
const TWO = { version: '2.0.0' }
const PRIVATE = { private: true }

export const ROWS: Record<string, Row[]> = {
  'a dependency on a member, by version': [
    linkedMember('npm links it', 'npm@11.6.2', PRIVATE),
    linkedMember('npm links one that is published, too', 'npm@11.6.2', {}),
    linkedMember('Yarn 1 links it', 'yarn@1.22.22', PRIVATE),
    linkedMember('Yarn 4 links it', YARN_4, {}),
    linkedMember('Bun links it', BUN, {}),
    linkedMember('pnpm 8 links it by default', PNPM_8, {}),
    linkedMember(
      'pnpm 8 keeps it with prefer-workspace-packages',
      PNPM_8,
      {},
      {
        installs: STAYS,
        files: { 'work/.npmrc': 'prefer-workspace-packages=true' },
      }
    ),
    linkedMember(
      'pnpm 9 with link-workspace-packages in .npmrc links it',
      PNPM_9,
      {},
      {
        files: { 'work/.npmrc': 'link-workspace-packages=true' },
      }
    ),
    linkedMember(
      'pnpm 10 keeps it with preferWorkspacePackages',
      PNPM_10_LATEST,
      {},
      {
        installs: STAYS,
        files: { 'work/pnpm-workspace.yaml': `${LINK_ON}preferWorkspacePackages: true\n` },
      }
    ),
    linkedMember(
      'pnpm 11 with linkWorkspacePackages links it',
      PNPM_11,
      {},
      {
        files: { 'work/pnpm-workspace.yaml': LINK_ON },
      }
    ),
    linkedMember('pnpm 12 with linkWorkspacePackages links it', PNPM_12, PRIVATE, {
      files: { 'work/pnpm-workspace.yaml': LINK_ON },
    }),
    linkedMember(
      'pnpm links the one of two members with a name that fits',
      PNPM_10_LATEST,
      {},
      {
        files: {
          'work/pnpm-workspace.yaml': LINK_ON,
          'work/packages/older/package.json': { name: SECRET, version: '0.5.0', private: true },
        },
      }
    ),
    linkedMember(
      'Yarn 4 counts the root of the workspace as a member',
      YARN_4,
      {},
      {
        files: {
          'work/package.json': {
            name: SECRET,
            version: '1.0.0',
            private: true,
            workspaces: ['packages/*'],
            packageManager: YARN_4,
          },
          'work/packages/secret/package.json': { name: 'other', version: '1.0.0' },
        },
      }
    ),
    linkedMember(
      'pnpm 10 with link-workspace-packages in .npmrc links it',
      PNPM_10_LATEST,
      {},
      {
        files: { 'work/.npmrc': 'link-workspace-packages=true' },
      }
    ),

    lookedUp('npm takes a version that the member does not have', 'npm@11.6.2', TWO),
    lookedUp('pnpm 12 links nothing by default', PNPM_12, {}),
    linkedMember(
      'a fresh pnpm 12 install takes a newer version, inup stays',
      PNPM_12,
      {},
      {
        installs: ['1.9.0'],
        files: { 'work/pnpm-workspace.yaml': LINK_ON },
      }
    ),
    lookedUp(
      'Yarn 4 without enableTransparentWorkspaces',
      YARN_4,
      {},
      {
        files: {
          'work/.yarnrc.yml': yml({ ...YARN_COMPANY, enableTransparentWorkspaces: false }),
        },
      }
    ),
    lookedUp(
      'Bun with linkWorkspacePackages off',
      BUN,
      {},
      {
        files: { 'work/bunfig.toml': '[install]\nlinkWorkspacePackages = false\n' },
      }
    ),
    lookedUp(
      'pnpm 11 reads no .npmrc for it',
      'pnpm@11.29.1',
      {},
      {
        files: { 'work/.npmrc': 'link-workspace-packages=true' },
      }
    ),

    lookedUp('npm takes a version that a private member does not have', 'npm@11.6.2', {
      ...PRIVATE,
      ...TWO,
    }),
    linkedMember(
      'npm gives a member itself for its own name',
      'npm@11.6.2',
      {},
      {
        files: {
          'work/packages/app/package.json': { ...APP, name: SECRET, version: '1.0.0' },
          'work/packages/secret/package.json': { name: 'other', version: '1.0.0' },
        },
      }
    ),
    lookedUp(
      'a private member that declares its own name, as in apps/storybook',
      'npm@11.6.2',
      {},
      {
        files: {
          'work/packages/app/package.json': {
            ...APP,
            name: SECRET,
            version: '0.0.0',
            private: true,
          },
          'work/packages/secret/package.json': { name: 'other', version: '1.0.0' },
        },
      }
    ),
    keptBack('a private member that pnpm does not link', PNPM_12, PRIVATE, {
      unlikeTheTool: true,
    }),
    keptBack('a private member, and no telling what pnpm does', 'pnpm', PRIVATE, {
      unlikeTheTool: true,
    }),
    keptBack('a member, and no telling what pnpm does', 'pnpm', {}, { unlikeTheTool: true }),
    keptBack(
      'a private member that a project in the workspace folder does not have as a member',
      'npm@11.6.2',
      PRIVATE,
      {
        dir: 'work',
        files: {
          'work/packages/app/package.json': { name: 'app' },
          'work/examples/one/package.json': APP,
        },
        unlikeTheTool: true,
      }
    ),
  ],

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
      { [ROOT]: BOTH },
      { unlikeTheTool: true }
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
        'work/package.json': { packageManager: 'pnpm@11.29.1' },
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
            'work/examples/r/package.json': { ...APP, packageManager: 'pnpm@11.29.1' },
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
          'work/package.json': { ...NPM_WORKSPACE, packageManager: 'pnpm@11.29.1' },
          'work/.npmrc': `registry=${OUTER}`,
          'work/packages/app/.npmrc': `@acme:registry=${MEMBER}`,
        },
        { [MEMBER]: ['@acme/secret'], [COMPANY]: ['tools'] }
      ),
      ...['pnpm@11.27.0', 'pnpm@12.5.0'].map((packageManager) => ({
        ...member(
          `except in ${packageManager}, which ignores the one of the project, too`,
          {
            'work/package.json': { packageManager },
            'work/pnpm-workspace.yaml': PNPM_WORKSPACE,
            'work/.npmrc': `registry=${OUTER}`,
            'work/examples/r/package.json': APP,
            'work/examples/r/.npmrc': `@acme:registry=${MEMBER}`,
          },
          { [OUTER]: BOTH },
          {
            warns: [
              '<root>/work/examples/r/.npmrc is ignored: in a workspace, only the .npmrc of the root counts',
            ],
          }
        ),
        dir: 'work/examples/r',
      })),
      member(
        'pnpm, listed again after an exclusion',
        {
          'work/package.json': { packageManager: 'pnpm@11.29.1' },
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
          'work/package.json': { packageManager: 'pnpm@11.29.1' },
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

  'Yarn 2 and newer: .yarnrc.yml': [
    projectOf(
      'a registry for the scope',
      YARN_4,
      { 'app/.yarnrc.yml': yml(yarnScope(COMPANY)) },
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] }
    ),
    projectOf(
      'a default registry',
      YARN_4,
      { 'app/.yarnrc.yml': yml({ npmRegistryServer: COMPANY }) },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'known by its lockfile only',
      'yarn',
      {
        'app/yarn.lock': '__metadata:\n  version: 8\n',
        'app/.yarnrc.yml': yml({ npmRegistryServer: COMPANY }),
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'the default of the project, the scope of the user',
      YARN_4,
      {
        'app/.yarnrc.yml': yml({ npmRegistryServer: OUTER }),
        'home/.yarnrc.yml': yml({ npmRegistryServer: MEMBER, ...yarnScope(COMPANY) }),
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'a folder above comes before the user',
      YARN_4,
      {
        '.yarnrc.yml': yml({ npmRegistryServer: OUTER, ...yarnScope(COMPANY) }),
        'home/.yarnrc.yml': yml({ npmRegistryServer: MEMBER, ...yarnScope(MEMBER) }),
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'it beats an .npmrc, also one that names the scope',
      YARN_4,
      {
        'app/.yarnrc.yml': yml({ npmRegistryServer: COMPANY }),
        'app/.npmrc': `registry=${OUTER}\n@acme:registry=${OUTER}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'an .npmrc still counts for what no .yarnrc.yml names',
      YARN_4,
      { 'app/.yarnrc.yml': yml(yarnScope(COMPANY)), 'app/.npmrc': `registry=${OUTER}` },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
      { unlikeTheTool: true }
    ),
    projectOf(
      'a variable, and what stands in for one that is not set',
      YARN_4,
      {
        'app/.yarnrc.yml': yml({
          npmRegistryServer: '${INUP_TEST_URL}',
          ...yarnScope(`\${INUP_TEST_UNSET:-${COMPANY}}`),
        }),
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
      { env: { INUP_TEST_URL: OUTER } }
    ),
    projectOf(
      'YARN_NPM_REGISTRY_SERVER beats the files, but not the registry of a scope',
      YARN_4,
      { 'app/.yarnrc.yml': yml({ npmRegistryServer: OUTER, ...yarnScope(COMPANY) }) },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] },
      { env: { YARN_NPM_REGISTRY_SERVER: ROOT } }
    ),
    projectOf(
      'another name for the file, which Yarn 4 does not use in the folder of the user',
      YARN_4,
      {
        'app/.other.yml': yml(yarnScope(COMPANY)),
        'app/.yarnrc.yml': yml(yarnScope(OUTER)),
        'home/.other.yml': yml({ npmRegistryServer: OUTER }),
        'home/.yarnrc.yml': yml({ npmRegistryServer: ROOT }),
      },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] },
      { env: { YARN_RC_FILENAME: '.other.yml' } }
    ),
    projectOf(
      'the same with Yarn 3, which uses it there, too',
      YARN_3,
      {
        'app/.other.yml': yml(yarnScope(COMPANY)),
        'home/.other.yml': yml({ npmRegistryServer: OUTER }),
        'home/.yarnrc.yml': yml({ npmRegistryServer: ROOT }),
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
      { env: { YARN_RC_FILENAME: '.other.yml' } }
    ),
    member(
      'a member puts its own file first, then the one of the root',
      {
        'work/package.json': { ...NPM_WORKSPACE, packageManager: YARN_4 },
        'work/.yarnrc.yml': yml({ npmRegistryServer: ROOT, ...yarnScope(ROOT) }),
        'work/packages/app/.yarnrc.yml': yml({ npmRegistryServer: MEMBER }),
      },
      { [ROOT]: ['@acme/secret'], [MEMBER]: ['tools'] }
    ),
    projectOf(
      'a scope in two files: Yarn 4 puts them together',
      YARN_4,
      {
        'app/.yarnrc.yml': yml({ npmScopes: { acme: { npmAlwaysAuth: true } } }),
        'home/.yarnrc.yml': yml(yarnScope(COMPANY)),
      },
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] }
    ),
    projectOf(
      'the same with Yarn 3, which goes by the nearer file and so to the public registry',
      YARN_3,
      {
        'app/.yarnrc.yml': yml({
          npmRegistryServer: OUTER,
          npmScopes: { acme: { npmAlwaysAuth: true } },
        }),
        'home/.yarnrc.yml': yml(yarnScope(COMPANY)),
      },
      { [OUTER]: ['tools'], [PUBLIC]: ['@acme/secret'] }
    ),
    projectOf(
      'the same with a registry for the scope in an .npmrc',
      YARN_3,
      {
        'app/.yarnrc.yml': yml({ npmScopes: { acme: { npmAlwaysAuth: true } } }),
        'app/.npmrc': `@acme:registry=${COMPANY}`,
      },
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
      { unlikeTheTool: true }
    ),
  ],

  'Yarn 2 and newer: a setting that is there twice': [
    ...[YARN_4, YARN_3].map((version) =>
      projectOf(
        `the last one counts, in ${version}`,
        version,
        {
          'app/.yarnrc.yml': `npmRegistryServer: "${OUTER}"\nnpmRegistryServer: "${COMPANY}"\n`,
        },
        { [COMPANY]: BOTH }
      )
    ),
  ],

  'Yarn 2 and newer: nobody is asked': [
    projectOf(
      'a variable that is not set, although the user has a registry',
      YARN_4,
      {
        'app/.yarnrc.yml': yml({ npmRegistryServer: '${INUP_TEST_UNSET}' }),
        'home/.yarnrc.yml': yml({ npmRegistryServer: COMPANY }),
        'home/.npmrc': `registry=${COMPANY}`,
      },
      {},
      {
        warns: [
          `registry in <root>/app/.yarnrc.yml uses \${INUP_TEST_UNSET}, which is not set, ${NO_DEFAULT}`,
        ],
      }
    ),
    projectOf(
      'no web address for the scope',
      YARN_4,
      { 'app/.yarnrc.yml': yml(yarnScope('npm.company.example')) },
      { [PUBLIC]: ['tools'] },
      { warns: [`@acme:registry in <root>/app/.yarnrc.yml is not a web address, ${NO_ACME}`] }
    ),
    projectOf(
      'an empty variable for the registry',
      YARN_4,
      {},
      {},
      {
        // Windows has no empty variables.
        env: { YARN_NPM_REGISTRY_SERVER: WINDOWS ? 'x' : '' },
        warns: [
          `registry in the environment is ${WINDOWS ? 'not a web address' : 'empty'}, ${NO_DEFAULT}`,
        ],
      }
    ),
    projectOf(
      'a file with a mistake',
      YARN_4,
      {
        'app/.yarnrc.yml': 'npmRegistryServer: [\n',
        'home/.yarnrc.yml': yml({ npmRegistryServer: COMPANY }),
      },
      {},
      {
        warns: [
          'could not read <root>/app/.yarnrc.yml (it is not valid YAML), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    ...(CAN_LOCK
      ? [
          projectOf(
            'a file of the user that nobody may read',
            YARN_4,
            { 'home/.yarnrc.yml': '' },
            {},
            {
              locked: ['home/.yarnrc.yml'],
              warns: [
                'could not read <root>/home/.yarnrc.yml (EACCES), so packages whose registry it may name are not looked up',
              ],
            }
          ),
        ]
      : []),
    projectOf(
      'a Yarn of unknown version',
      'yarn',
      { 'app/.yarnrc.yml': yml(yarnScope(COMPANY)), 'app/.npmrc': `registry=${OUTER}` },
      { [OUTER]: ['tools'] },
      {
        warns: [
          `which of <root>/app/.yarnrc.yml and <root>/app/.npmrc names the registry depends on the version of yarn, ${NO_ACME}. ${VERSION}`,
        ],
      }
    ),
  ],

  'Yarn 2 and newer: files that say nothing about a registry': [
    projectOf(
      'a file with a mistake',
      YARN_4,
      { 'app/.yarnrc.yml': 'nodeLinker: [\n' },
      { [PUBLIC]: BOTH },
      { unlikeTheTool: true }
    ),
    projectOf(
      'npmScopes with nothing in it',
      YARN_4,
      { 'app/.yarnrc.yml': `npmRegistryServer: "${COMPANY}"\nnpmScopes:\nnpmRegistries:\n` },
      { [COMPANY]: BOTH }
    ),
  ],

  'Yarn 1: .yarnrc': [
    projectOf(
      'a registry for the scope, and a default one',
      'yarn@1.22.22',
      {
        'app/.yarnrc': `# yarn\r\nregistry "${OUTER}" # default\r\n"@acme:registry" "${COMPANY}"\r\n`,
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'an .npmrc comes first, also the one of the user',
      'yarn@1.22.22',
      {
        'app/.yarnrc': `registry "${OUTER}"\n"@acme:registry" "${COMPANY}"\n`,
        'home/.npmrc': `registry=${ROOT}`,
      },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] }
    ),
    projectOf(
      'the user comes before the folders above',
      'yarn@1.22.22',
      {
        'home/.yarnrc': `registry "${COMPANY}"\n`,
        '.yarnrc': `registry "${OUTER}"\n"@acme:registry" "${ROOT}"\n`,
      },
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] }
    ),
    projectOf(
      'the file of the machine',
      'yarn@1.22.22',
      { [`${NODE_PREFIX}/etc/yarnrc`]: `registry "${COMPANY}"\n` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'YARN_REGISTRY beats the files, but not the registry of a scope',
      'yarn@1.22.22',
      {
        'app/.npmrc': `registry=${OUTER}`,
        'app/.yarnrc': `"@acme:registry" "${COMPANY}"\n`,
      },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] },
      { env: { YARN_REGISTRY: ROOT } }
    ),
    projectOf(
      '--registry in a .yarnrc beats an .npmrc',
      'yarn@1.22.22',
      { 'app/.npmrc': `registry=${PUBLIC}`, 'home/.yarnrc': `--registry "${COMPANY}"\n` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      '--registry of the user beats the one of the project',
      'yarn@1.22.22',
      {
        'app/.yarnrc': `--registry "${PUBLIC}"\n`,
        'home/.yarnrc': `--registry "${COMPANY}"\n`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      '--registry in a folder above beats the one of the machine, but not the one of the project',
      'yarn@1.22.22',
      {
        'work/.yarnrc': `--registry "${COMPANY}"\n`,
        'work/app/package.json': { ...APP, packageManager: 'yarn@1.22.22' },
        '.yarnrc': `--registry "${OUTER}"\n`,
        [`${NODE_PREFIX}/etc/yarnrc`]: `--registry "${PUBLIC}"\n`,
      },
      { [COMPANY]: BOTH },
      { dir: 'work/app' }
    ),
    projectOf(
      'npm_config_registry beats YARN_REGISTRY',
      'yarn@1.22.22',
      {},
      { [COMPANY]: BOTH },
      { env: { npm_config_registry: COMPANY, YARN_REGISTRY: PUBLIC } }
    ),
    projectOf(
      'a registry without quotes, which Yarn cannot read',
      'yarn@1.22.22',
      { 'app/.yarnrc': `env:\n  registry "${OUTER}"\n  registry ${OUTER}\nregistry ${COMPANY}\n` },
      { [COMPANY]: BOTH },
      { unlikeTheTool: true }
    ),
    projectOf(
      'a variable, which Yarn does not fill in: nobody is asked',
      'yarn@1.22.22',
      { 'app/.yarnrc': 'registry "https://${INUP_TEST_URL}/"\n' },
      {},
      {
        env: { INUP_TEST_URL: 'npm.company.example' },
        warns: [
          `registry in <root>/app/.yarnrc has a variable in it, which is not filled in there, ${NO_DEFAULT}`,
        ],
      }
    ),
    ...[`"${COMPANY}`, `"${COMPANY}\\x"`].map((value) =>
      projectOf(
        `${JSON.stringify(value)}, which is no text in quotes: nobody is asked`,
        'yarn@1.22.22',
        { 'app/.yarnrc': `registry ${value}\n` },
        {},
        {
          warns: [
            'could not read <root>/app/.yarnrc (it is not valid Yarn config), so packages whose registry it may name are not looked up',
          ],
        }
      )
    ),
  ],

  'pnpm-workspace.yaml': [
    ...['pnpm@10.34.10', 'pnpm@11.29.1', PNPM_12, 'pnpm'].map((version) =>
      projectOf(
        `registries, in ${version.includes('@') ? version : 'a pnpm of unknown version'}`,
        version,
        {
          'app/pnpm-workspace.yaml': yml({ registries: { default: OUTER, '@acme': COMPANY } }),
          'app/.npmrc': `registry=${ROOT}\n@acme:registry=${ROOT}`,
        },
        { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
        { env: { npm_config_registry: MEMBER } }
      )
    ),
    projectOf(
      'only a scope in it, and the default in an .npmrc',
      'pnpm',
      {
        'app/pnpm-workspace.yaml': yml({ registries: { '@acme': COMPANY } }),
        'app/.npmrc': `registry=${ROOT}`,
      },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] }
    ),
    projectOf(
      'registries by their address',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': yml({
          registries: { [OUTER]: { scopes: ['@'] }, [COMPANY]: { scopes: ['@acme'] }, [ROOT]: {} },
        }),
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    ...['pnpm@10.34.10', 'pnpm@11.29.1', PNPM_12].map((version) =>
      projectOf(
        `registries merged from another place in the file, in ${version}`,
        version,
        {
          'app/pnpm-workspace.yaml': `catalogs:\n  a: &a { default: "${COMPANY}" }\nregistries:\n  <<: *a\n`,
        },
        { [COMPANY]: BOTH }
      )
    ),
    projectOf(
      'registries with nothing in it',
      PNPM_12,
      { 'app/pnpm-workspace.yaml': 'registries:\n', 'app/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'registry, which beats the default one in registries',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': yml({ registry: COMPANY, registries: { default: OUTER } }),
        'app/.npmrc': `registry=${ROOT}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'registry, which pnpm 10 ignores',
      'pnpm@10.34.10',
      {
        'app/pnpm-workspace.yaml': yml({ registry: OUTER }),
        'app/.npmrc': `registry=${COMPANY}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'registry, in a pnpm of unknown version: nobody is asked',
      'pnpm',
      { 'app/pnpm-workspace.yaml': yml({ registry: COMPANY }) },
      {},
      {
        warns: [
          `whether <root>/app/pnpm-workspace.yaml names the registry depends on the version of pnpm, ${NO_DEFAULT}. ${VERSION}`,
        ],
      }
    ),
    projectOf(
      'a default registry: pnpm 12 still goes by the .npmrc for a scope',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': yml({ registries: { default: OUTER } }),
        'home/.npmrc': `@acme:registry=${COMPANY}`,
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'a default registry: pnpm 10 forgets the scope in the .npmrc',
      'pnpm@10.34.10',
      {
        'app/pnpm-workspace.yaml': yml({ registries: { default: OUTER } }),
        'home/.npmrc': `@acme:registry=${COMPANY}`,
      },
      { [OUTER]: BOTH }
    ),
    member(
      'a member',
      {
        'work/package.json': { packageManager: PNPM_12 },
        'work/pnpm-workspace.yaml': yml({
          packages: ['packages/*'],
          registries: { '@acme': ROOT },
        }),
        'work/packages/app/.npmrc': '',
      },
      { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] }
    ),
    ...['pnpm@10.34.10', 'pnpm@11.27.0', 'pnpm@11.28.0', 'pnpm@12.5.0', 'pnpm@12.6.0'].map(
      (packageManager) => {
        // The last versions that take every project below the file for a member.
        const isOuter = /@(10|11\.27|12\.5)\./.test(packageManager)
        return {
          ...member(
            `a project that the workspace does not list, with ${packageManager}`,
            {
              'work/package.json': { packageManager },
              'work/pnpm-workspace.yaml': yml({
                packages: ['packages/*'],
                registries: { '@acme': ROOT },
              }),
              'work/examples/r/package.json': APP,
            },
            isOuter ? { [ROOT]: ['@acme/secret'], [COMPANY]: ['tools'] } : { [COMPANY]: BOTH }
          ),
          dir: 'work/examples/r',
          // pnpm 10 stops there: `registries` names no default one.
          unlikeTheTool: packageManager.startsWith('pnpm@10'),
        }
      }
    ),
    projectOf(
      'a variable, which pnpm does not fill in there: nobody is asked',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': yml({ registries: { '@acme': '${INUP_TEST_URL}' } }),
        'app/.npmrc': `registry=${COMPANY}`,
      },
      { [COMPANY]: ['tools'] },
      {
        env: { INUP_TEST_URL: COMPANY },
        warns: [
          `@acme:registry in <root>/app/pnpm-workspace.yaml has a variable in it, which is not filled in there, ${NO_ACME}`,
        ],
      }
    ),
    projectOf(
      'nothing for the scope: nobody is asked',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': 'registries:\n  "@acme":\n',
        'app/.npmrc': `registry=${COMPANY}`,
      },
      { [COMPANY]: ['tools'] },
      { warns: [`@acme:registry in <root>/app/pnpm-workspace.yaml is empty, ${NO_ACME}`] }
    ),
  ],

  'a registry that redirects, as npm follows it': (() => {
    const elsewhere = 'https://cdn.example/files/'
    const token = '//npm.company.example/:_authToken=made-up'
    const redirected = (name: string, from: string, to: string, rest: Partial<Row>): Row =>
      projectOf(
        name,
        'npm',
        { 'app/.npmrc': `registry=${from}`, 'home/.npmrc': token },
        { [COMPANY]: BOTH, [to]: BOTH },
        { redirects: { [COMPANY]: to }, ...rest }
      )
    return [
      redirected('to another host, which gets the names and no token', COMPANY, elsewhere, {
        unsigned: [elsewhere],
      }),
      // The same host, by another protocol: the plain upgrade to https keeps the token, as in npm.
      projectOf(
        'from http to https of the same host, with the token',
        'npm',
        {
          'app/.npmrc': 'registry=http://npm.company.example/',
          'home/.npmrc': token,
        },
        { [COMPANY]: BOTH, [`${COMPANY}up/`]: ['@acme/secret'] },
        { redirects: { [`${COMPANY}@`]: `${COMPANY}up/@` }, unsigned: [] }
      ),
      // A 302 turns the audit into a request without the list, so it says nothing about the packages.
      redirected('an audit that is redirected with 302 is not an answer', COMPANY, elsewhere, {
        redirectStatus: 302,
        unsigned: [elsewhere],
        unaudited: ['https://npm.company.example'],
      }),
    ]
  })(),

  'a token in the path of a registry is not printed': [
    ...(
      [
        ['in an .npmrc, from a variable', 'npm', 'app/.npmrc', `registry=${PATH_TOKEN}`],
        ['written out in full', 'npm', 'app/.npmrc', `registry=${COMPANY}s3cret/npm/`],
        ['in a .yarnrc.yml', YARN_4, 'app/.yarnrc.yml', yml({ npmRegistryServer: PATH_TOKEN })],
        ['in a bunfig.toml', BUN, 'app/bunfig.toml', bunfig(`${COMPANY}s3cret/npm/`)],
      ] as const
    ).map(([name, manager, file, content]) =>
      projectOf(
        name,
        manager,
        { [file]: content },
        { [`${COMPANY}s3cret/npm/`]: BOTH },
        {
          env: { INUP_TEST_TOKEN: 's3cret' },
          auditFails: [COMPANY],
          unaudited: ['https://npm.company.example'],
          secret: 's3cret',
        }
      )
    ),
  ],

  "pnpm's own global files": [
    projectOf(
      'config.yaml and auth.ini, where pnpm 12 keeps them',
      PNPM_12,
      {
        [`${PNPM_FOLDER}/config.yaml`]: yml({ registries: { '@acme': '${INUP_TEST_URL}' } }),
        [`${PNPM_FOLDER}/auth.ini`]: `registry=${OUTER}\n@acme:registry=${ROOT}`,
        [`${PNPM_FOLDER}/rc`]: `registry=${ROOT}`,
        'home/.npmrc': `registry=${ROOT}`,
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
      { env: { INUP_TEST_URL: COMPANY } }
    ),
    projectOf(
      'rc, where pnpm 10 keeps it, after every .npmrc',
      'pnpm@10.34.10',
      {
        [`${PNPM_FOLDER}/rc`]: `registry=${ROOT}\n@acme:registry=${COMPANY}`,
        [`${PNPM_FOLDER}/config.yaml`]: yml({ registry: ROOT }),
        [`${PNPM_FOLDER}/auth.ini`]: `registry=${ROOT}`,
        [`${NODE_PREFIX}/etc/npmrc`]: `registry=${OUTER}`,
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'in XDG_CONFIG_HOME',
      PNPM_12,
      { 'xdg/pnpm/config.yaml': yml({ registry: COMPANY }) },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      'in PNPM_CONFIG_HOME, which takes the place of the other folder',
      PNPM_12,
      {
        'pnpm/config.yaml': yml({ registry: COMPANY }),
        'xdg/pnpm/config.yaml': yml({ registry: OUTER }),
      },
      { [COMPANY]: BOTH },
      { env: { ...XDG, PNPM_CONFIG_HOME: '<root>/pnpm' } }
    ),
    projectOf(
      'PNPM_CONFIG_HOME is nothing to pnpm 11',
      'pnpm@11.29.1',
      {
        'pnpm/config.yaml': yml({ registry: OUTER }),
        'xdg/pnpm/config.yaml': yml({ registry: COMPANY }),
      },
      { [COMPANY]: BOTH },
      { env: { ...XDG, PNPM_CONFIG_HOME: '<root>/pnpm' } }
    ),
    projectOf(
      'the project comes first: pnpm-workspace.yaml before config.yaml, .npmrc before auth.ini',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': yml({ registries: { '@acme': COMPANY } }),
        'app/.npmrc': `registry=${ROOT}`,
        'xdg/pnpm/config.yaml': yml({ registries: { '@acme': OUTER } }),
        'xdg/pnpm/auth.ini': `registry=${OUTER}`,
      },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] },
      { env: XDG }
    ),
    projectOf(
      'but config.yaml before the .npmrc of the project',
      PNPM_12,
      { 'app/.npmrc': `registry=${ROOT}`, 'xdg/pnpm/config.yaml': yml({ registry: COMPANY }) },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      'pnpm 11.5.2 reads no registry from config.yaml',
      'pnpm@11.5.2',
      {
        'app/.npmrc': `registry=${COMPANY}`,
        'xdg/pnpm/config.yaml': yml({ registry: ROOT, registries: { '@acme': ROOT } }),
      },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      'pnpm 11.10 reads registry from config.yaml, and not yet registries',
      'pnpm@11.10.0',
      { 'xdg/pnpm/config.yaml': yml({ registry: COMPANY, registries: { '@acme': ROOT } }) },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      '_auth in config.yaml, where nothing else names a registry',
      PNPM_12,
      {
        'home/.npmrc': `registry=${OUTER}`,
        [`${NODE_PREFIX}/etc/npmrc`]: `@acme:registry=${ROOT}`,
        'xdg/pnpm/config.yaml': yml({
          _auth: { [COMPANY]: { '@': { authToken: 't' }, '@acme': { authToken: 't' } } },
        }),
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
      { env: XDG }
    ),
    projectOf(
      '_auth with a token that is not set, and a field that only a later pnpm knows',
      PNPM_12,
      {
        'xdg/pnpm/config.yaml': yml({
          _auth: {
            [COMPANY]: { '@': { authToken: '${INUP_TEST_UNSET}' }, later: 'something' },
          },
        }),
      },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      'a config.yaml about other things',
      PNPM_12,
      { 'app/.npmrc': `registry=${COMPANY}`, 'xdg/pnpm/config.yaml': 'storeDir: /made/up\n' },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      "another user file, which config.yaml names, instead of the user's .npmrc",
      PNPM_12,
      {
        'xdg/pnpm/config.yaml': yml({ npmrcAuthFile: '${INUP_TEST_DIR}/company.npmrc' }),
        'company.npmrc': `registry=${COMPANY}`,
        'home/.npmrc': `registry=${ROOT}`,
      },
      { [COMPANY]: BOTH },
      { env: { ...XDG, INUP_TEST_DIR: '<root>' } }
    ),
    projectOf(
      'a config.yaml with a mistake: nobody is asked',
      PNPM_12,
      { 'xdg/pnpm/config.yaml': 'registry: [\n' },
      {},
      {
        env: XDG,
        warns: [
          'could not read <root>/xdg/pnpm/config.yaml (it is not valid YAML), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    projectOf(
      'a list of registries in config.yaml: nobody is asked',
      PNPM_12,
      { 'xdg/pnpm/config.yaml': yml({ registries: [COMPANY] }) },
      {},
      {
        env: XDG,
        warns: [
          'could not read <root>/xdg/pnpm/config.yaml (registries is not a table), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    projectOf(
      'an _auth in config.yaml that pnpm stops at: nobody is asked',
      PNPM_12,
      { 'xdg/pnpm/config.yaml': yml({ _auth: { 'npm.company.example': { '@': {} } } }) },
      {},
      {
        env: XDG,
        warns: [
          'could not read <root>/xdg/pnpm/config.yaml (_auth has a registry that is no web address), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    // Without `packageManager` the installed pnpm runs. A mirror in a place of the user was set for
    // it, and the public registry must not learn the names because another version doesn't read it.
    ...(
      [
        ['auth.ini', { 'xdg/pnpm/auth.ini': `registry=${COMPANY}` }],
        ['config.yaml', { 'xdg/pnpm/config.yaml': yml({ registry: COMPANY }) }],
        [
          'registries in config.yaml',
          { 'xdg/pnpm/config.yaml': yml({ registries: { default: COMPANY } }) },
        ],
        ['rc', { 'xdg/pnpm/rc': `registry=${COMPANY}` }],
      ] as const
    ).map(([place, files]) =>
      projectOf(
        `a mirror only in the ${place}, in a pnpm of unknown version`,
        'pnpm',
        files,
        { [COMPANY]: BOTH },
        { env: XDG }
      )
    ),
    projectOf(
      'a mirror only in _auth of config.yaml, in a pnpm of unknown version',
      'pnpm',
      { 'xdg/pnpm/config.yaml': yml({ _auth: { [COMPANY]: { '@': { authToken: 't' } } } }) },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    projectOf(
      'a mirror in config.yaml is nothing to pnpm 10',
      'pnpm@10.34.10',
      { 'xdg/pnpm/config.yaml': yml({ registry: COMPANY }) },
      { [PUBLIC]: BOTH },
      { env: XDG }
    ),
    projectOf(
      'the registry of a scope only in the auth.ini, in a pnpm of unknown version',
      'pnpm',
      { 'xdg/pnpm/auth.ini': `@acme:registry=${COMPANY}` },
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
      { env: XDG }
    ),
    projectOf(
      'a mirror in config.yaml and another in the .npmrc, in a pnpm of unknown version',
      'pnpm',
      { 'xdg/pnpm/config.yaml': yml({ registry: ROOT }), 'app/.npmrc': `registry=${COMPANY}` },
      {},
      {
        env: XDG,
        warns: [
          `which of <root>/xdg/pnpm/config.yaml and <root>/app/.npmrc names the registry depends on the version of pnpm, ${NO_DEFAULT}. ${VERSION}`,
        ],
      }
    ),
    projectOf(
      'config.yaml names the public registry and the .npmrc another, in a pnpm of unknown version',
      'pnpm',
      { 'xdg/pnpm/config.yaml': yml({ registry: PUBLIC }), 'app/.npmrc': `registry=${COMPANY}` },
      {},
      {
        env: XDG,
        warns: [
          `which of <root>/xdg/pnpm/config.yaml and <root>/app/.npmrc names the registry depends on the version of pnpm, ${NO_DEFAULT}. ${VERSION}`,
        ],
      }
    ),
  ],

  'the variables of pnpm': [
    projectOf(
      'pnpm_config_registry beats every file, but not the registry of a scope',
      PNPM_12,
      {
        'app/pnpm-workspace.yaml': yml({ registries: { default: OUTER, '@acme': COMPANY } }),
        'app/.npmrc': `registry=${OUTER}`,
      },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] },
      { env: { PNPM_CONFIG_REGISTRY: ROOT } }
    ),
    projectOf(
      'pnpm 10 ignores pnpm_config_registry',
      'pnpm@10.34.10',
      { 'app/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { env: { pnpm_config_registry: ROOT } }
    ),
    // Windows doesn't tell the cases of a name apart.
    ...(WINDOWS
      ? []
      : [
          projectOf(
            'pnpm 11.0.0 takes no name in upper case',
            'pnpm@11.0.0',
            { 'app/.npmrc': `registry=${COMPANY}` },
            { [COMPANY]: BOTH },
            { env: { PNPM_CONFIG_REGISTRY: ROOT } }
          ),
        ]),
    projectOf(
      'pnpm_config__auth beats every file, also for a scope',
      PNPM_12,
      { 'app/pnpm-workspace.yaml': yml({ registries: { default: OUTER, '@acme': OUTER } }) },
      { [ROOT]: ['tools'], [COMPANY]: ['@acme/secret'] },
      {
        env: {
          pnpm_config__auth: yml({
            [ROOT]: { '@': { authToken: 't' } },
            [COMPANY]: { '@acme': { authToken: 't' } },
          }),
        },
      }
    ),
    projectOf(
      'a pnpm_config__auth with a mistake: nobody is asked',
      PNPM_12,
      {},
      {},
      {
        env: { pnpm_config__auth: '{' },
        warns: [
          'could not read pnpm_config__auth (it is not valid JSON), so packages whose registry it may name are not looked up',
        ],
      }
    ),
    projectOf(
      'pnpm_config_registry, in a pnpm of unknown version',
      'pnpm',
      {},
      { [COMPANY]: BOTH },
      { env: { pnpm_config_registry: COMPANY } }
    ),
    projectOf(
      'the userconfig of actions/setup-node, without packageManager',
      'pnpm',
      {
        'runner/.npmrc': `//npm.company.example/:_authToken=\${NODE_AUTH_TOKEN}\n@acme:registry=${COMPANY}\nalways-auth=false`,
      },
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
      {
        env: { NPM_CONFIG_USERCONFIG: '<root>/runner/.npmrc', NODE_AUTH_TOKEN: 'made-up' },
        // 11.0.0 alone reads ~/.npmrc instead of that file.
        installed: ['10.34.10', '11.29.1', '12.31.0'],
      }
    ),
    projectOf(
      'pnpm_config_npmrc_auth_file names another user file',
      PNPM_12,
      { 'company.npmrc': `registry=${COMPANY}`, 'home/.npmrc': `registry=${ROOT}` },
      { [COMPANY]: BOTH },
      { env: { pnpm_config_npmrc_auth_file: '<root>/company.npmrc' } }
    ),
    projectOf(
      'pnpm 11.0.0 takes no user file from a variable',
      'pnpm@11.0.0',
      { 'other.npmrc': `registry=${ROOT}`, 'home/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { env: { npm_config_userconfig: '<root>/other.npmrc' } }
    ),
  ],

  'npm_config_registry with pnpm': [
    projectOf(
      'it does not beat an .npmrc in pnpm 12',
      PNPM_12,
      { 'app/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { env: { npm_config_registry: PUBLIC } }
    ),
    projectOf(
      'it does in pnpm 10',
      'pnpm@10.34.10',
      { 'app/.npmrc': `registry=${OUTER}` },
      { [COMPANY]: BOTH },
      { env: { npm_config_registry: COMPANY } }
    ),
    projectOf(
      'in a pnpm of unknown version, nobody is asked',
      'pnpm',
      { 'app/.npmrc': `registry=${COMPANY}` },
      {},
      {
        env: { npm_config_registry: PUBLIC },
        warns: [
          `which of <root>/app/.npmrc and the environment names the registry depends on the version of pnpm, ${NO_DEFAULT}. ${VERSION}`,
        ],
      }
    ),
    ...['pnpm', PNPM_12].map((version) =>
      projectOf(
        `it counts where no file names a registry, in ${version}`,
        version,
        {},
        { [COMPANY]: BOTH },
        { env: { npm_config_registry: COMPANY }, unlikeTheTool: true }
      )
    ),
  ],

  'Bun: bunfig.toml': [
    ...['bun@1.3.14', BUN, 'bun'].map((version) =>
      projectOf(
        `a registry for the scope, and a default one, in ${version}`,
        version,
        { 'app/bunfig.toml': bunfig(OUTER, COMPANY) },
        { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
      )
    ),
    projectOf(
      'as tables',
      BUN,
      {
        'app/bunfig.toml': `[install.registry]\nurl = '${OUTER}' # default\n[install.scopes]\n"@acme" = {\n  url = "${COMPANY}",\n  token = "t"\n}\n`,
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'the default of the project, the scope of the user',
      BUN,
      { 'app/bunfig.toml': bunfig(OUTER), 'home/.bunfig.toml': bunfig(ROOT, COMPANY) },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] }
    ),
    projectOf(
      'the file of the user in XDG_CONFIG_HOME, which replaces the one in their folder',
      BUN,
      { 'xdg/.bunfig.toml': bunfig(COMPANY), 'home/.bunfig.toml': bunfig(OUTER, OUTER) },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    ...['bun@1.3.14', 'bun@1.4.0', BUN].map((version) =>
      projectOf(
        `an .npmrc in XDG_CONFIG_HOME, which replaces the one in their folder, too, in ${version}`,
        version,
        { 'xdg/.npmrc': `registry=${COMPANY}`, 'home/.npmrc': `@acme:registry=${PUBLIC}` },
        { [COMPANY]: BOTH },
        { env: XDG }
      )
    ),
    projectOf(
      'without one there, Bun before 1.4 passes over the .npmrc in the folder of the user',
      'bun@1.3.14',
      { 'app/bunfig.toml': bunfig(COMPANY), 'home/.npmrc': `registry=${PUBLIC}` },
      { [COMPANY]: BOTH },
      { env: XDG }
    ),
    ...['bun@1.4.0', BUN].map((version) =>
      projectOf(
        `newer versions read it, in ${version}`,
        version,
        { 'app/bunfig.toml': bunfig(OUTER), 'home/.npmrc': `@acme:registry=${COMPANY}` },
        { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
        { env: XDG }
      )
    ),
    projectOf(
      'XDG_CONFIG_HOME that is no full path counts as not set',
      BUN,
      {
        'home/.bunfig.toml': bunfig(COMPANY),
        'home/.npmrc': `@acme:registry=${OUTER}`,
        'app/xdg/.bunfig.toml': bunfig(MEMBER, MEMBER),
      },
      { [OUTER]: ['@acme/secret'], [COMPANY]: ['tools'] },
      { env: { XDG_CONFIG_HOME: 'xdg' } }
    ),
    projectOf(
      'but Bun before 1.4.4 reads no .bunfig.toml then',
      'bun@1.4.0',
      {
        'home/.bunfig.toml': bunfig(PUBLIC, PUBLIC),
        'home/.npmrc': `registry=${COMPANY}`,
        'app/xdg/.bunfig.toml': bunfig(MEMBER, MEMBER),
      },
      { [COMPANY]: BOTH },
      { env: { XDG_CONFIG_HOME: 'xdg' } }
    ),
    projectOf(
      'and Bun before 1.4 no .npmrc in the folder of the user, either',
      'bun@1.3.14',
      { 'app/bunfig.toml': bunfig(COMPANY), 'home/.npmrc': `registry=${PUBLIC}` },
      { [COMPANY]: BOTH },
      { env: { XDG_CONFIG_HOME: 'xdg' } }
    ),
    projectOf(
      'npm_config_userconfig names the .npmrc of the user',
      BUN,
      { 'start/rc': `registry=${COMPANY}`, 'home/.npmrc': `@acme:registry=${PUBLIC}` },
      { [COMPANY]: BOTH },
      { env: { npm_config_userconfig: '<root>/start/rc' } }
    ),
    projectOf(
      'but not for Bun before 1.4.4',
      'bun@1.4.0',
      { 'start/rc': `@acme:registry=${PUBLIC}`, 'home/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { env: { npm_config_userconfig: '<root>/start/rc' } }
    ),
    projectOf(
      'the global npmrc, which Bun does not read, does not beat a bunfig.toml',
      'bun@1.3.14',
      {
        'app/bunfig.toml': bunfig(COMPANY),
        [`${NODE_PREFIX}/etc/npmrc`]: `registry=${PUBLIC}\n@acme:registry=${PUBLIC}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'it counts where nothing else names a registry',
      BUN,
      { [`${NODE_PREFIX}/etc/npmrc`]: `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { unlikeTheTool: true }
    ),
    projectOf(
      'so does the .npmrc in the folder of the user that npm_config_userconfig replaces',
      BUN,
      { 'start/rc': '', 'home/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { env: { npm_config_userconfig: '<root>/start/rc' }, unlikeTheTool: true }
    ),
    projectOf(
      'Bun 1.4 and newer put it before an .npmrc',
      'bun@1.4.0',
      {
        'home/.bunfig.toml': bunfig(COMPANY),
        'app/.npmrc': `registry=${OUTER}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'older versions put it after an .npmrc',
      'bun@1.3.14',
      { 'app/bunfig.toml': bunfig(OUTER), 'home/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'a Bun of unknown version, where the files disagree: nobody is asked',
      'bun',
      { 'app/bunfig.toml': bunfig(OUTER), 'app/.npmrc': `registry=${COMPANY}` },
      {},
      {
        warns: [
          `which of <root>/app/bunfig.toml and <root>/app/.npmrc names the registry depends on the version of bun, ${NO_DEFAULT}. ${VERSION}`,
        ],
      }
    ),
    projectOf(
      'BUN_CONFIG_REGISTRY beats npm_config_registry and the files, but not the registry of a scope',
      BUN,
      { 'app/bunfig.toml': bunfig(OUTER, COMPANY) },
      { [COMPANY]: ['@acme/secret'], [ROOT]: ['tools'] },
      { env: { BUN_CONFIG_REGISTRY: ROOT, npm_config_registry: OUTER } }
    ),
    ...['bun@1.3.14', BUN].flatMap((version) =>
      ['BUN_CONFIG_REGISTRY', 'npm_config_registry'].map((variable) =>
        projectOf(
          `a scope with only a token uses the default registry of the files, not ${variable}, in ${version}`,
          version,
          { 'app/bunfig.toml': BUN_SCOPE_TOKEN },
          { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
          { env: { [variable]: PUBLIC } }
        )
      )
    ),
    ...['token = "$NOT_SET"', 'username = "made-up"', 'password = "made-up"'].map((login) =>
      projectOf(
        `the same with ${login}`,
        BUN,
        { 'app/bunfig.toml': bunfig(COMPANY).concat(`scopes.acme = { ${login} }\n`) },
        { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
        { env: { BUN_CONFIG_REGISTRY: PUBLIC } }
      )
    ),
    ...['""', '{}', '{ url = "", token = "" }'].map((entry) =>
      projectOf(
        `a scope with nothing uses the one of BUN_CONFIG_REGISTRY, too: ${entry}`,
        BUN,
        { 'app/bunfig.toml': bunfig(PUBLIC).concat(`[install.scopes]\nacme = ${entry}\n`) },
        { [COMPANY]: BOTH },
        { env: { BUN_CONFIG_REGISTRY: COMPANY } }
      )
    ),
    projectOf(
      'but not before 1.4.4',
      'bun@1.4.3',
      { 'app/bunfig.toml': bunfig(COMPANY).concat('[install.scopes]\nacme = {}\n') },
      { [COMPANY]: ['@acme/secret'], [PUBLIC]: ['tools'] },
      { env: { BUN_CONFIG_REGISTRY: PUBLIC } }
    ),
    projectOf(
      'a scope with an address from an empty variable: nobody is asked',
      BUN,
      { 'app/bunfig.toml': bunfig(COMPANY).concat('[install.scopes]\nacme = "$EMPTY"\n') },
      { [COMPANY]: ['tools'] },
      {
        env: { EMPTY: '' },
        toolStops: true,
        warns: [
          '@acme:registry in <root>/app/bunfig.toml is empty, so @acme packages are not looked up',
        ],
      }
    ),
    projectOf(
      'a scope with only a token beats the registry that an .npmrc has for it',
      BUN,
      { 'app/bunfig.toml': BUN_SCOPE_TOKEN, 'home/.npmrc': `@acme:registry=${PUBLIC}` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'before 1.4 it does not',
      'bun@1.3.14',
      { 'app/bunfig.toml': BUN_SCOPE_TOKEN, 'home/.npmrc': `@acme:registry=${OUTER}` },
      { [OUTER]: ['@acme/secret'], [COMPANY]: ['tools'] }
    ),
    projectOf(
      'it beats the one that the user has for it, too',
      BUN,
      { 'app/bunfig.toml': BUN_SCOPE_TOKEN, 'home/.bunfig.toml': bunfig(PUBLIC, PUBLIC) },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'where no file names a default registry, the one for the scope in an .npmrc counts',
      BUN,
      {
        'app/bunfig.toml': '[install.scopes]\nacme = { token = "made-up" }\n',
        'app/.npmrc': `@acme:registry=${COMPANY}`,
      },
      { [COMPANY]: ['@acme/secret'], [OUTER]: ['tools'] },
      { env: { BUN_CONFIG_REGISTRY: OUTER }, unlikeTheTool: true }
    ),
    projectOf(
      'or else the one of a variable',
      BUN,
      { 'app/bunfig.toml': '[install.scopes]\nacme = { token = "made-up" }\n' },
      { [COMPANY]: BOTH },
      { env: { BUN_CONFIG_REGISTRY: COMPANY }, unlikeTheTool: true }
    ),
    projectOf(
      'a default registry that cannot be used is not used for such a scope, either',
      BUN,
      {
        'app/bunfig.toml': '[install]\nregistry = "npm.company"\nscopes.acme = { token = "t" }\n',
      },
      { [PUBLIC]: ['tools'] },
      {
        env: { BUN_CONFIG_REGISTRY: PUBLIC },
        warns: [`registry in <root>/app/bunfig.toml is not a web address, ${NO_DEFAULT}`],
      }
    ),
    projectOf(
      'a Bun of unknown version, where the files agree but for a login in the address',
      'bun',
      {
        'app/bunfig.toml': bunfig(COMPANY.replace('//', '//user:made-up@')),
        'app/.npmrc': `registry=${COMPANY}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'a file with a BOM',
      BUN,
      { 'app/bunfig.toml': `\uFEFF# registries\n${bunfig(COMPANY)}` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      '[[install]], which Bun passes over',
      BUN,
      {
        'app/bunfig.toml': `[[install]]\nregistry = "${OUTER}"\n[[a]]\n[[a]]\n[a.b]\nc = 1\n`,
        'app/.npmrc': `registry=${COMPANY}`,
      },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      '[install] twice, which Bun took before 1.4',
      'bun@1.3.14',
      { 'app/bunfig.toml': `[install]\nregistry = "${COMPANY}"\n[install]\nexact = true\n` },
      { [COMPANY]: BOTH }
    ),
    projectOf(
      'a file with a mistake that names no registry',
      BUN,
      { 'app/bunfig.toml': '[test]\npreload =\n', 'app/.npmrc': `registry=${COMPANY}` },
      { [COMPANY]: BOTH },
      { unlikeTheTool: true }
    ),
    member(
      'in a member, the file of the root counts',
      {
        'work/package.json': { ...NPM_WORKSPACE, packageManager: BUN },
        'work/bunfig.toml': bunfig(ROOT),
        'work/packages/app/bunfig.toml': bunfig(MEMBER, MEMBER),
      },
      { [ROOT]: BOTH }
    ),
    member(
      'a package.json that cannot be read above a member: nobody is asked',
      {
        'work/package.json': '{',
        'work/bunfig.toml': bunfig(ROOT),
        'work/packages/app/bun.lock': '',
      },
      {},
      {
        warns: [
          `which of <root>/home/.npmrc and <root>/work/bunfig.toml names the registry depends on <root>/work/package.json, which could not be read (it is not valid JSON), ${NO_DEFAULT}`,
        ],
      }
    ),
    projectOf(
      'the one of a folder above does not count',
      BUN,
      { 'bunfig.toml': bunfig(OUTER) },
      { [PUBLIC]: BOTH }
    ),
    projectOf(
      'a variable',
      BUN,
      { 'app/bunfig.toml': bunfig('$INUP_TEST_URL') },
      { [COMPANY]: BOTH },
      { env: { INUP_TEST_URL: COMPANY } }
    ),
    projectOf(
      'a variable that is not set: nobody is asked',
      BUN,
      {
        'app/bunfig.toml': '[install.scopes]\nacme = { url = "$INUP_TEST_UNSET" }\n',
        'app/.npmrc': `registry=${COMPANY}`,
      },
      { [COMPANY]: ['tools'] },
      {
        warns: [
          `@acme:registry in <root>/app/bunfig.toml uses \${INUP_TEST_UNSET}, which is not set, ${NO_ACME}`,
        ],
      }
    ),
    projectOf(
      'a file with a mistake: nobody is asked',
      BUN,
      { 'app/bunfig.toml': `[install\nregistry = "${COMPANY}"\n` },
      {},
      {
        warns: [
          'could not read <root>/app/bunfig.toml (it is not valid TOML), so packages whose registry it may name are not looked up',
        ],
      }
    ),
  ],

  'a setting of the wrong kind: nobody is asked': [
    ...[YARN_4, YARN_3].flatMap((version) =>
      [
        [`npmRegistryServer: ["${COMPANY}"]\n`, 'npmRegistryServer is not text'],
        [yml({ npmRegistryServer: { url: COMPANY } }), 'npmRegistryServer is not text'],
        [yml({ npmScopes: COMPANY }), 'npmScopes is not a table'],
        [yml({ npmScopes: [yarnScope(COMPANY).npmScopes] }), 'npmScopes is not a table'],
        [yml({ npmScopes: { acme: COMPANY } }), 'an entry of npmScopes is not a table'],
        [
          `x: &x\n  npmRegistryServer: "${COMPANY}"\nnpmScopes:\n  acme:\n    <<: *x\n`,
          'an entry of npmScopes has a merge key',
        ],
        [
          `x: &x\n  acme:\n    npmRegistryServer: "${COMPANY}"\nnpmScopes:\n  <<: *x\n`,
          'npmScopes has a merge key',
        ],
        [`x: &x\n  npmRegistryServer: "${COMPANY}"\n<<: *x\n`, 'it has a merge key'],
        [yml({ npmRegistries: [COMPANY] }), 'npmRegistries is not a table'],
        [yml({ npmRegistries: { [COMPANY]: 't' } }), 'an entry of npmRegistries is not a table'],
        [yml({ npmRegistryServer: COMPANY, npmAuthToken: ['t'] }), 'npmAuthToken is not text'],
        [yml({ npmRegistryServer: COMPANY, npmAuthIdent: { a: 't' } }), 'npmAuthIdent is not text'],
        [yml([{ npmRegistryServer: COMPANY }]), 'it is not a table'],
      ].map(([content, problem]) => wrongKind(version, 'app/.yarnrc.yml', content, problem))
    ),
    wrongKind(YARN_4, 'home/.yarnrc.yml', yml({ npmScopes: 'acme' }), 'npmScopes is not a table'),
    // Yarn 4 lets a file say with this what becomes of the same setting in the other files.
    ...[
      [{ npmScopes: { onConflict: 'reset', ...yarnScope(COMPANY).npmScopes } }, 'npmScopes'],
      [{ npmScopes: { acme: { onConflict: 'reset' } } }, 'an entry of npmScopes'],
      [{ npmRegistries: { onConflict: 'reset' } }, 'npmRegistries'],
    ].map(([settings, name]) =>
      wrongKind(YARN_4, 'app/.yarnrc.yml', yml(settings), `${name} has onConflict in it`, {
        toolStops: false,
      })
    ),
    ...['pnpm@10.34.10', 'pnpm@11.29.1', PNPM_12].flatMap((version) =>
      [
        [yml({ registries: COMPANY }), 'registries is not a table'],
        [yml({ registries: [COMPANY] }), 'registries is not a table'],
        [yml({ registries: 5 }), 'registries is not a table'],
        [yml({ registries: { default: [COMPANY] } }), 'an entry of registries is not text'],
        [yml({ registries: { default: 5 } }), 'an entry of registries is not text'],
        [yml({ registries: { [COMPANY]: '@acme' } }), 'an entry of registries is not a table'],
        [
          yml({ registries: { [COMPANY]: { scopes: '@acme' } } }),
          'scopes in an entry of registries is not a list',
        ],
        [yml([{ registries: { default: COMPANY } }]), 'it is not a table'],
        ['registries\n', 'it is not a table'],
      ].map(([content, problem]) => wrongKind(version, 'app/pnpm-workspace.yaml', content, problem))
    ),
    wrongKind(
      PNPM_12,
      'app/pnpm-workspace.yaml',
      yml({ registry: [COMPANY] }),
      'registry is not text'
    ),
    ...['bun@1.3.14', BUN].flatMap((version) =>
      [
        [`[install]\nregistry = ["${COMPANY}"]\n`, 'install.registry is not text'],
        ['[install]\nregistry = 5\n', 'install.registry is not text'],
        [`[install.registry]\nurl.x = "${COMPANY}"\n`, 'url in install.registry is not text'],
        [`[install]\nregistry = { url = ["${COMPANY}"] }\n`, 'url in install.registry is not text'],
        [
          `[install]\nregistry = { url = "${COMPANY}", token = {} }\n`,
          'token in install.registry is not text',
        ],
        [
          `[install]\nregistry = { url = "${COMPANY}", username = [{}], password = "t" }\n`,
          'username in install.registry is not text',
        ],
        [`[install]\nscopes = "${COMPANY}"\n`, 'install.scopes is not a table'],
        [`[[install.scopes]]\nacme = "${COMPANY}"\n`, 'install.scopes is not a table'],
        [`[install.scopes]\nacme = ["${COMPANY}"]\n`, 'an entry of install.scopes is not text'],
        [
          `[install.scopes.acme.url]\nx = "${COMPANY}"\n`,
          'url in an entry of install.scopes is not text',
        ],
      ].map(([content, problem]) => wrongKind(version, 'app/bunfig.toml', content, problem))
    ),
    ...['bun@1.3.14', BUN].flatMap((version) =>
      [
        `[install]\nregistry = "${COMPANY}"\n[[install]]\nexact = true\n`,
        `[[install]]\nregistry = "${COMPANY}"\n[install]\nexact = true\n`,
        `[install]\nregistry = "${COMPANY}"\nregistry = "${PUBLIC}"\n`,
      ].map((content) => wrongKind(version, 'app/bunfig.toml', content, 'it is not valid TOML'))
    ),
    wrongKind(
      BUN,
      'home/.bunfig.toml',
      '[install.scopes.acme]\nurl.x = "a"\n',
      'url in an entry of install.scopes is not text'
    ),
  ],

  'nothing but its file tells the package manager': [
    {
      name: 'a .yarnrc of Yarn 1, which newer versions ignore: nobody is asked',
      files: { 'app/package.json': APP, 'app/.yarnrc': `registry "${COMPANY}"\n` },
      asked: {},
      warns: [
        `whether <root>/app/.yarnrc names the registry depends on the version of yarn, ${NO_DEFAULT}. ${VERSION}`,
      ],
    },
    {
      name: 'a .yarnrc.yml, which Yarn 1 ignores: nobody is asked',
      files: { 'app/package.json': APP, 'app/.yarnrc.yml': yml({ npmRegistryServer: COMPANY }) },
      asked: {},
      warns: [
        `whether <root>/app/.yarnrc.yml names the registry depends on the version of yarn, ${NO_DEFAULT}. ${VERSION}`,
      ],
    },
    {
      name: 'a pnpm-workspace.yaml',
      files: {
        'app/package.json': APP,
        'app/pnpm-workspace.yaml': yml({ registries: { default: COMPANY } }),
      },
      asked: { [COMPANY]: BOTH },
    },
    {
      name: 'a bunfig.toml',
      files: { 'app/package.json': APP, 'app/bunfig.toml': bunfig(COMPANY) },
      asked: { [COMPANY]: BOTH },
    },
  ],

  'the files of the others do not count': [
    ...['npm@12.2.3', 'yarn@1.22.22', YARN_4, PNPM_12, BUN].map((packageManager) =>
      projectOf(
        packageManager,
        packageManager,
        {
          ...(!packageManager.startsWith('yarn') && {
            'app/.yarnrc': `registry "${OUTER}"\n`,
            'app/.yarnrc.yml': yml({ npmRegistryServer: OUTER }),
          }),
          ...(packageManager === 'yarn@1.22.22' && {
            'app/.yarnrc.yml': yml({ npmRegistryServer: OUTER }),
          }),
          ...(packageManager === YARN_4 && { 'app/.yarnrc': `registry "${OUTER}"\n` }),
          ...(packageManager !== PNPM_12 && {
            'app/pnpm-workspace.yaml': yml({ registry: OUTER, registries: { default: OUTER } }),
          }),
          ...(packageManager !== BUN && { 'app/bunfig.toml': bunfig(OUTER, OUTER) }),
          'home/.npmrc': `registry=${COMPANY}`,
        },
        { [COMPANY]: BOTH },
        { unlikeTheTool: packageManager === YARN_4 }
      )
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

/** How the registries of a row answer. */
export function answersOf({ auditFails = [], ...row }: Partial<Row>): Answering {
  const { redirects = {}, redirectStatus = 307 } = row
  return ({ method, host, url }) => {
    const address = `https://${host}${url}`
    const moved = Object.entries(redirects).find(([from]) => address.startsWith(from))
    if (moved) {
      const [from, to] = moved
      return { status: redirectStatus, headers: { location: to + address.slice(from.length) } }
    }
    const isDown = method === 'POST' && auditFails.some((base) => address.startsWith(base))
    return isDown ? { status: 500 } : undefined
  }
}

/** The registries that got a request without credentials. */
export function unsignedRegistries(requests: RecordedRequest[]): string[] {
  const unsigned = requests.filter(({ headers }) => !headers.authorization)
  return Object.keys(askedNames(unsigned)).sort()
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
  const { outdated, failed, unaudited } = JSON.parse(stdout)
  const names = (list: { name: string }[]) => list.map(({ name }) => name).sort()
  return {
    outdated: names(outdated),
    failed: names(failed),
    warns: stderr
      .filter((line) => line.startsWith('Warning: npm config: '))
      .map((line) => line.slice('Warning: npm config: '.length))
      .map((line) => line.replaceAll(root, '<root>').replaceAll('\\', '/')),
    unaudited: (unaudited as { registry: string | null }[]).flatMap(({ registry }) =>
      registry === null ? [] : [registry]
    ),
    warned: stderr.flatMap((line) => /could not be checked at (\S+) —/.exec(line)?.slice(1) ?? []),
  }
}

/** A name that nobody was asked about is reported as that, and not as up to date. */
export function expectedOutcome({ asked, warns = [], linked = [], unaudited = [] }: Row) {
  const known = Object.values(asked).flat()
  return {
    outdated: BOTH.filter((name) => known.includes(name)),
    failed: BOTH.filter((name) => !known.includes(name) && !linked.includes(name)),
    warns,
    unaudited,
    warned: unaudited,
  }
}
