import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstallPlaces } from '../../../src/shared/install-places'
import { PackageManagerDetector } from '../../../src/shared/package-manager'
import type { PackageManager } from '../../../src/shared/types'

const NPM = 'npm install'
const PNPM = 'pnpm install --no-frozen-lockfile'
const YARN = 'yarn install --no-immutable'
const BUN = 'bun install'
const NEVER = 'neverInstalled'

const YARN_1 = '# yarn lockfile v1\n'
const YARN_4 = '__metadata:\n  version: 9\n'
const members = (...globs: string[]) => ({ workspaces: globs })
const yaml = (...globs: string[]) => JSON.stringify({ packages: globs })

interface Row {
  name: string
  /** Beside a package.json for each project that is asked about. */
  files: Record<string, string | object>
  /** Path to target. Both are paths in the root. */
  links?: Record<string, string>
  /**
   * Project to `<command> in <folder>`, with `, started in <folder>` when that is another one, or to
   * why nothing is installed. Several places are joined with ` + `.
   */
  installs: Record<string, string>
  /** The folder inup is started in, when that is not the root. */
  start?: string
  run?: PackageManager
  forAll?: true
}

/** What the package managers do was tried with npm 10 to 12, pnpm 9 to 12, Yarn 1 and 4, Bun 1.5. */
const ROWS: Row[] = [
  {
    name: 'members at the root of their workspace, the root in its own folder',
    files: { 'package.json': members('packages/*'), 'yarn.lock': YARN_4 },
    installs: { '.': `${YARN} in .`, 'packages/a': `${YARN} in .`, 'packages/b': `${YARN} in .` },
  },
  {
    name: 'pnpm members at the folder of pnpm-workspace.yaml',
    files: { 'pnpm-workspace.yaml': yaml('packages/*'), 'pnpm-lock.yaml': '' },
    installs: { '.': `${PNPM} in .`, 'packages/a': `${PNPM} in .` },
  },
  {
    name: 'a member with a stray lockfile at the root, with the package manager of the root',
    files: {
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/a/package-lock.json': '{}',
      'packages/b/yarn.lock': YARN_1,
    },
    installs: { 'packages/a': `${NPM} in .`, 'packages/b': `${NPM} in .` },
  },
  {
    name: 'a project no workspace lists in its own folder, with its own package manager',
    files: {
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'examples/yarn/yarn.lock': YARN_4,
      'examples/pnpm/pnpm-lock.yaml': '',
      'examples/bun/bun.lock': '',
      'examples/old-bun/bun.lockb': '',
      'examples/shrunk/npm-shrinkwrap.json': '{}',
      'examples/field/package.json': { packageManager: 'pnpm@10.0.0' },
      'examples/field/package-lock.json': '{}',
    },
    installs: {
      'examples/yarn': `${YARN} in examples/yarn`,
      'examples/pnpm': `${PNPM} in examples/pnpm`,
      'examples/bun': `${BUN} in examples/bun`,
      'examples/old-bun': `${BUN} in examples/old-bun`,
      'examples/shrunk': `${NPM} in examples/shrunk`,
      'examples/field': `${PNPM} in examples/field`,
    },
  },
  {
    name: 'one without a lockfile that was installed there too, with the package manager above it',
    files: {
      'repo/package.json': members('packages/*'),
      'repo/yarn.lock': YARN_1,
      'repo/tools/x/node_modules/left/package.json': {},
      'plain/package.json': {},
      'plain/bun.lock': '',
    },
    installs: {
      'repo/tools/x': `${YARN} in repo/tools/x`,
      // Without a workspace around it, no matter whether it was installed before.
      'plain/tools/x': `${BUN} in plain/tools/x`,
      other: `${NPM} in other`,
    },
  },
  {
    name: 'an excluded folder like one that no workspace lists',
    files: {
      'package.json': members('packages/*', '!packages/old', '!packages/new'),
      'package-lock.json': '{}',
      'packages/old/package-lock.json': '{}',
    },
    installs: {
      'packages/a': `${NPM} in .`,
      'packages/old': `${NPM} in packages/old`,
      'packages/new': NEVER,
    },
  },
  {
    name: 'an excluded folder with Yarn 1 at the root, and in the folder too when it has a lockfile',
    files: {
      'package.json': members('packages/*', '!packages/old', '!packages/new'),
      'yarn.lock': YARN_1,
      'packages/a/yarn.lock': YARN_1,
      'packages/old/yarn.lock': YARN_1,
    },
    installs: {
      // Only started in an excluded folder does Yarn 1 care for the exclusion.
      'packages/old': `${YARN} in packages/old + ${YARN} in .`,
      'packages/new': `${YARN} in .`,
      'packages/a': `${YARN} in .`,
    },
  },
  {
    name: 'a pnpm project in the folder of a pnpm workspace that does not list it',
    files: {
      'pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm-lock.yaml': '',
      'examples/locked/pnpm-lock.yaml': '',
      'examples/npm/package-lock.json': '{}',
      'examples/installed/node_modules/.modules.yaml': '',
      'examples/root/pnpm-workspace.yaml': 'nodeLinker: hoisted',
      'examples/root/pnpm-lock.yaml': '',
    },
    installs: {
      'examples/locked': `${PNPM} --ignore-workspace in examples/locked`,
      'examples/installed': `${PNPM} --ignore-workspace in examples/installed`,
      'examples/npm': `${NPM} in examples/npm`,
      // The nearest pnpm-workspace.yaml is its own.
      'examples/root': `${PNPM} in examples/root`,
    },
  },
  {
    name: 'a pnpm workspace whose file has settings only',
    files: {
      'pnpm-workspace.yaml': 'nodeLinker: hoisted',
      'pnpm-lock.yaml': '',
      'docs/pnpm-lock.yaml': '',
    },
    installs: {
      '.': `${PNPM} in .`,
      docs: `${PNPM} --ignore-workspace in docs`,
      template: NEVER,
    },
  },
  {
    name: 'every project below a pnpm-workspace.yaml that cannot be read at its folder',
    files: { 'pnpm-workspace.yaml': 'packages: [', 'pnpm-lock.yaml': '' },
    installs: { '.': `${PNPM} in .`, 'packages/a': `${PNPM} in .` },
  },
  {
    name: 'pnpm without a lockfile, by its workspace file',
    files: { 'pnpm-workspace.yaml': yaml('packages/*') },
    installs: { '.': `${PNPM} in .`, 'packages/a': `${PNPM} in .` },
  },
  {
    name: 'a root with both kinds of list by its lockfile',
    files: {
      'yarn/package.json': members('packages/*'),
      'yarn/pnpm-workspace.yaml': yaml('libs/*'),
      'yarn/yarn.lock': YARN_1,
      'pnpm/package.json': members('packages/*'),
      'pnpm/pnpm-workspace.yaml': yaml('libs/*'),
      'pnpm/pnpm-lock.yaml': '',
      'yarn/libs/a/node_modules/left/package.json': {},
      'pnpm/packages/a/node_modules/left/package.json': {},
    },
    installs: {
      'yarn/packages/a': `${YARN} in yarn`,
      'yarn/libs/a': `${YARN} in yarn/libs/a`,
      // pnpm doesn't read `workspaces`.
      'pnpm/packages/a': `${PNPM} --ignore-workspace in pnpm/packages/a`,
      'yarn/libs/new': NEVER,
      'pnpm/packages/new': NEVER,
      'pnpm/libs/a': `${PNPM} in pnpm`,
    },
  },
  {
    name: 'a project that several workspaces list wherever it is in a lockfile',
    files: {
      'pnpm-workspace.yaml': yaml('**'),
      'pnpm-lock.yaml': '',
      'site/package.json': members('apps/*'),
      'site/yarn.lock': YARN_1,
      'lib/package.json': members('apps/*'),
      'npm/package.json': members('**'),
      'npm/package-lock.json': '{}',
      'npm/inner/pnpm-workspace.yaml': yaml('p/*'),
      'npm/inner/pnpm-lock.yaml': '',
      'npm/fresh/pnpm-workspace.yaml': yaml('p/*'),
    },
    installs: {
      'site/apps/a': `${YARN} in site + ${PNPM} in .`,
      // Without a lockfile it is pnpm's, which doesn't read that list.
      'lib/apps/a': `${PNPM} in .`,
      'npm/inner/p/a': `${PNPM} in npm/inner + ${NPM} in npm + ${PNPM} in .`,
      'npm/inner/q/a': `${NPM} in npm + ${PNPM} in .`,
      'npm/fresh/p/a': `${NPM} in npm + ${PNPM} in .`,
    },
  },
  {
    name: 'a project in the nearest workspace only, when the one around that has no lockfile',
    files: {
      'package.json': members('**'),
      'inner/pnpm-workspace.yaml': yaml('p/*'),
      'inner/pnpm-lock.yaml': '',
    },
    installs: { 'inner/p/a': `${PNPM} in inner` },
  },
  {
    name: 'workspaces within workspaces, as each package manager has them',
    files: {
      ...Object.fromEntries(
        ['npm', 'bun', 'yarn1', 'yarn4'].flatMap((root) => [
          [`${root}/package.json`, members('packages/*')],
          [`${root}/packages/x/package.json`, members('inner/*')],
          [`${root}/packages/x/inner/y/package.json`, members('deep/*')],
        ])
      ),
      'npm/package-lock.json': '{}',
      'npm/packages/x/package-lock.json': '{}',
      'bun/bun.lock': '',
      'bun/packages/x/bun.lock': '',
      'yarn1/yarn.lock': YARN_1,
      'yarn1/packages/x/yarn.lock': YARN_1,
      'yarn4/yarn.lock': YARN_4,
      'pnpm/pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm/pnpm-lock.yaml': '',
      'pnpm/packages/x/pnpm-workspace.yaml': yaml('inner/*'),
      'pnpm/packages/x/pnpm-lock.yaml': '',
    },
    installs: {
      // Started in packages/x, npm and Bun would install the outer workspace without y.
      'npm/packages/x/inner/y': `${NPM} in npm/packages/x, started in npm/packages/x/inner/y`,
      'npm/packages/x': `${NPM} in npm`,
      'bun/packages/x/inner/y': `${BUN} in bun/packages/x, started in bun/packages/x/inner/y`,
      'yarn1/packages/x/inner/y': `${YARN} in yarn1/packages/x`,
      'yarn4/packages/x/inner/y': `${YARN} in yarn4`,
      'yarn4/packages/x/inner/y/deep/z': `${YARN} in yarn4`,
      'pnpm/packages/x/inner/y': `${PNPM} in pnpm/packages/x`,
      'pnpm/packages/x': `${PNPM} in pnpm/packages/x + ${PNPM} in pnpm`,
    },
  },
  {
    name: 'nothing for the members of a member that was never installed by itself',
    files: {
      ...Object.fromEntries(
        ['npm', 'bun', 'yarn1'].flatMap((root) => [
          [`${root}/package.json`, members('packages/*')],
          [`${root}/packages/x/package.json`, members('inner/*')],
          // The install of the outer workspace leaves that, too.
          [`${root}/packages/x/node_modules/left/package.json`, {}],
        ])
      ),
      'npm/package-lock.json': '{}',
      'bun/bun.lock': '',
      'yarn1/yarn.lock': YARN_1,
      'pnpm/pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm/pnpm-lock.yaml': '',
      'pnpm/packages/x/pnpm-workspace.yaml': yaml('inner/*'),
      'pnpm/packages/x/node_modules/.modules.yaml': '',
      'deep/package.json': members('packages/**'),
      'deep/package-lock.json': '{}',
      'deep/packages/x/package.json': members('inner/*'),
    },
    installs: {
      'npm/packages/x/inner/y': NEVER,
      'npm/packages/x': `${NPM} in npm`,
      'bun/packages/x/inner/y': NEVER,
      'bun/packages/x': `${BUN} in bun`,
      'yarn1/packages/x/inner/y': NEVER,
      'yarn1/packages/x': `${YARN} in yarn1`,
      'pnpm/packages/x/inner/y': NEVER,
      'pnpm/packages/x': `${PNPM} in pnpm`,
      // Unless the outer workspace lists them, too.
      'deep/packages/x/inner/y': `${NPM} in deep`,
    },
  },
  {
    name: 'the members of a member that inup is started in',
    files: {
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/x/package.json': members('inner/*'),
    },
    installs: {
      'packages/x/inner/y': `${NPM} in packages/x, started in packages/x/inner/y`,
      'packages/x': `${NPM} in .`,
    },
    start: 'packages/x',
  },
  {
    name: 'a member that is a link, with each package manager',
    files: {
      ...Object.fromEntries(
        ['npm', 'bun', 'yarn1', 'yarn4'].map((root) => [
          `${root}/package.json`,
          members('packages/*'),
        ])
      ),
      'npm/package-lock.json': '{}',
      'bun/bun.lock': '',
      'yarn1/yarn.lock': YARN_1,
      'yarn4/yarn.lock': YARN_4,
      'pnpm/pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm/pnpm-lock.yaml': '',
      // Left there by an install in the folder: the package managers pass over it in a member.
      'npm/src/locked/package-lock.json': '{}',
    },
    links: {
      ...Object.fromEntries(
        ['npm', 'bun', 'yarn1', 'yarn4', 'pnpm'].map((root) => [
          `${root}/packages/a`,
          `${root}/src/a`,
        ])
      ),
      'npm/packages/locked': 'npm/src/locked',
    },
    installs: {
      'npm/src/a': `${NPM} in npm`,
      'npm/src/locked': `${NPM} in npm`,
      'npm/src/b': NEVER,
      'bun/src/a': `${BUN} in bun`,
      'yarn1/src/a': `${YARN} in yarn1`,
      'yarn4/src/a': `${YARN} in yarn4`,
      'pnpm/src/a': `${PNPM} in pnpm`,
    },
  },
  {
    name: 'a member with several paths once, whichever of them is listed',
    files: {
      'package.json': members('packages/*', 'apps/*', '!packages/hidden', '!apps/hidden'),
      'package-lock.json': '{}',
    },
    links: {
      'packages/both': 'src/both',
      'apps/both': 'src/both',
      'packages/one': 'src/one',
      'other/one': 'src/one',
      'other/real': 'packages/real',
      'apps/hidden': 'packages/shown',
      'apps/shown': 'packages/hidden',
    },
    installs: {
      'src/both': `${NPM} in .`,
      'src/one': `${NPM} in .`,
      'packages/real': `${NPM} in .`,
      'packages/shown': `${NPM} in .`,
      'packages/hidden': `${NPM} in .`,
    },
  },
  {
    name: 'a project in each workspace that it is linked into',
    files: {
      'package.json': members('libs/*'),
      'package-lock.json': '{}',
      'one/package.json': members('packages/*'),
      'one/yarn.lock': YARN_1,
      'two/pnpm-workspace.yaml': yaml('packages/*'),
      'two/pnpm-lock.yaml': '',
    },
    links: {
      'one/packages/a': 'shared/a',
      'two/packages/a': 'shared/a',
      'two/packages/b': 'libs/b',
    },
    installs: {
      'shared/a': `${YARN} in one + ${PNPM} in two`,
      'libs/b': `${NPM} in . + ${PNPM} in two`,
    },
  },
  {
    name: 'what lies in a linked folder as each package manager looks for it',
    files: {
      ...Object.fromEntries(
        ['npm', 'bun', 'yarn1', 'yarn4'].flatMap((root) => [
          [`${root}/package.json`, members('packages/**', 'all/**')],
          [`${root}/src/package.json`, {}],
        ])
      ),
      'npm/package-lock.json': '{}',
      'bun/bun.lock': '',
      'yarn1/yarn.lock': YARN_1,
      'yarn4/yarn.lock': YARN_4,
      'pnpm/pnpm-workspace.yaml': yaml('packages/**', 'all/**'),
      'pnpm/pnpm-lock.yaml': '',
    },
    links: Object.fromEntries(
      ['npm', 'bun', 'yarn1', 'yarn4', 'pnpm'].flatMap((root) => [
        [`${root}/packages/single`, `${root}/one/single`],
        [`${root}/packages/group`, `${root}/groups`],
        [`${root}/all`, `${root}/named`],
      ])
    ),
    installs: {
      'npm/one/single': `${NPM} in npm`,
      'npm/groups/a': NEVER,
      'npm/named/a': `${NPM} in npm`,
      'yarn1/one/single': `${YARN} in yarn1`,
      'yarn1/groups/a': NEVER,
      'yarn1/named/a': `${YARN} in yarn1`,
      'yarn4/one/single': `${YARN} in yarn4`,
      'yarn4/groups/a': `${YARN} in yarn4`,
      'yarn4/named/a': `${YARN} in yarn4`,
      'pnpm/one/single': `${PNPM} in pnpm`,
      'pnpm/groups/a': `${PNPM} in pnpm`,
      'pnpm/named/a': `${PNPM} in pnpm`,
      'bun/one/single': NEVER,
      'bun/groups/a': NEVER,
      'bun/named/a': `${BUN} in bun`,
    },
  },
  {
    name: 'no more because of a link that leads to a folder around it',
    files: {
      'pnpm-workspace.yaml': yaml('packages/**'),
      'pnpm-lock.yaml': '',
      'one/package.json': members('packages/*'),
      'one/yarn.lock': YARN_1,
      'two/package.json': members('packages/*'),
      'two/yarn.lock': YARN_1,
    },
    links: {
      'packages/a/up': '.',
      // Two workspaces that have each other for a member.
      'one/packages/two': 'two',
      'two/packages/one': 'one',
    },
    installs: {
      'packages/a': `${PNPM} in .`,
      'tools/x': NEVER,
      one: `${YARN} in two`,
      two: `${YARN} in one`,
    },
  },
  {
    name: 'a member that is a link when inup is started in it',
    files: { 'package.json': members('libs', 'packages/*'), 'package-lock.json': '{}' },
    links: { 'packages/a': 'src/a' },
    installs: { 'src/a': `${NPM} in .` },
    start: 'src/a',
  },
  {
    name: 'a member deep in a pnpm workspace that is a link when inup is started below it',
    files: { 'pnpm-workspace.yaml': yaml('!packages/x', 'packages/**'), 'pnpm-lock.yaml': '' },
    links: { 'packages/deep/er/a': 'src/a' },
    installs: { 'src/a': `${PNPM} in .` },
    start: 'src/a/lib',
  },
  {
    name: 'a linked package.json in the folder of the link',
    files: {
      'root/package-lock.json': '{}',
      'member/package.json': members('packages/*'),
      'member/package-lock.json': '{}',
      'locked/package-lock.json': '{}',
      'locked/conf/package-lock.json': '{}',
    },
    links: {
      'root/package.json': 'root/conf/package.json',
      'member/packages/a/package.json': 'member/conf/package.json',
      'member/packages/b/package.json': 'member/conf/package.json',
      'locked/package.json': 'locked/conf/package.json',
      'base/a/package.json': 'base/shared.json',
      'base/b/package.json': 'base/shared.json',
    },
    installs: {
      'root/conf': `${NPM} in root`,
      'member/conf': `${NPM} in member`,
      'locked/conf': `${NPM} in locked/conf + ${NPM} in locked`,
      // Nobody can tell which of them was installed.
      'base/a': `${NPM} in base/a + ${NPM} in base/b`,
    },
  },
  {
    name: 'a Yarn workspace that is a member of a pnpm workspace',
    files: {
      'pnpm-workspace.yaml': yaml('**'),
      'pnpm-lock.yaml': '',
      'site/package.json': members('apps/*'),
      'site/yarn.lock': YARN_4,
    },
    installs: { 'site/apps/a': `${YARN} in site + ${PNPM} in .` },
  },
  {
    name: 'the package manager of the run where nothing names one',
    files: { 'package.json': members('packages/*'), 'tools/x/node_modules/left/package.json': {} },
    installs: { '.': `${BUN} in .`, 'packages/a': `${BUN} in .`, 'tools/x': `${BUN} in tools/x` },
    run: 'bun',
  },
  {
    name: '--package-manager npm everywhere, by the list that npm reads',
    files: {
      'package.json': members('packages/*'),
      'pnpm-workspace.yaml': yaml('libs/*'),
      'pnpm-lock.yaml': '',
      'libs/a/node_modules/left/package.json': {},
      'examples/yarn/yarn.lock': YARN_4,
    },
    installs: {
      'packages/a': `${NPM} in .`,
      'libs/a': `${NPM} in libs/a`,
      'libs/new': NEVER,
      // Any lockfile shows that it is installed by itself.
      'examples/yarn': `${NPM} in examples/yarn`,
    },
    run: 'npm',
    forAll: true,
  },
  {
    name: '--package-manager pnpm everywhere, by the list that pnpm reads',
    files: {
      'package.json': members('packages/*'),
      'pnpm-workspace.yaml': yaml('libs/*'),
      'package-lock.json': '{}',
      'packages/a/node_modules/left/package.json': {},
    },
    installs: {
      'packages/a': `${PNPM} --ignore-workspace in packages/a`,
      'libs/a': `${PNPM} in .`,
    },
    run: 'pnpm',
    forAll: true,
  },
  {
    name: 'nothing in a project in a workspace that was never installed, with each package manager',
    files: {
      ...Object.fromEntries(
        ['npm', 'yarn1', 'yarn4', 'bun'].map((root) => [
          `${root}/package.json`,
          members('packages/*'),
        ])
      ),
      'npm/package-lock.json': '{}',
      'npm/templates/locked/package-lock.json': '{}',
      'npm/templates/field/package.json': { packageManager: 'pnpm@10.0.0' },
      'yarn1/yarn.lock': YARN_1,
      'yarn4/yarn.lock': YARN_4,
      'yarn4/templates/field/package.json': { packageManager: 'yarn@4.12.0' },
      'bun/bun.lock': '',
      'pnpm/pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm/pnpm-lock.yaml': '',
    },
    installs: {
      'npm/packages/create-app': `${NPM} in npm`,
      'npm/packages/create-app/template-a': NEVER,
      'npm/templates/locked': `${NPM} in npm/templates/locked`,
      'npm/templates/field': NEVER,
      'yarn1/templates/a': NEVER,
      'yarn4/templates/a': NEVER,
      'yarn4/templates/field': NEVER,
      'bun/templates/a': NEVER,
      'pnpm/templates/a': NEVER,
    },
  },
  {
    name: 'nothing for a template that is a workspace itself, nor for its members',
    files: {
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'templates/npm/package.json': members('apps/*'),
      'templates/pnpm/pnpm-workspace.yaml': yaml('apps/*'),
    },
    installs: {
      'templates/npm': NEVER,
      'templates/npm/apps/a': NEVER,
      'templates/pnpm': NEVER,
      'templates/pnpm/apps/a': NEVER,
    },
  },
  {
    name: 'the folder inup is started in, installed before or not',
    files: { 'package.json': members('packages/*'), 'package-lock.json': '{}' },
    installs: { 'templates/a': `${NPM} in templates/a`, 'templates/a/nested': NEVER },
    start: 'templates/a',
  },
  {
    name: 'the workspace of a member that inup is started in, installed before or not',
    files: {
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'templates/a/package.json': members('apps/*'),
    },
    installs: { 'templates/a/apps/web': `${NPM} in templates/a` },
    start: 'templates/a/apps/web',
  },
]

// Windows lets only administrators link files.
const linksFiles = ({ links = {} }: Row) => Object.keys(links).some((path) => /json$/.test(path))
const TRIED = process.platform === 'win32' ? ROWS.filter((row) => !linksFiles(row)) : ROWS

describe('InstallPlaces', () => {
  let root: string

  const write = (path: string, content: string | object = {}) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const link = (target: string, path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    const type = target.endsWith('.json') ? 'file' : 'junction'
    symlinkSync(join(root, target), join(root, path), type)
  }
  const places = (run: PackageManager = 'npm', { start = '.', forAll = false } = {}) =>
    new InstallPlaces(PackageManagerDetector.getInfo(run), { cwd: join(root, start), forAll })
  const shown = (folder: string) => folder.slice(root.length + 1).replaceAll('\\', '/') || '.'

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-places-')))
    // Nothing above can answer.
    mkdirSync(join(root, '.git'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it.each(TRIED)('installs $name', ({ files, links = {}, installs, run, forAll, start }) => {
    for (const [path, content] of Object.entries(files)) write(path, content)
    for (const target of Object.values(links)) {
      if (target.endsWith('.json')) write(target)
      else mkdirSync(join(root, target), { recursive: true })
    }
    for (const [path, target] of Object.entries(links)) link(target, path)
    for (const project of Object.keys(installs)) {
      if (!existsSync(join(root, project, 'package.json'))) write(join(project, 'package.json'))
    }

    const asked = places(run, { forAll, start })
    const found = Object.keys(installs).map((project) => {
      const all = asked.of(join(root, project)).map(({ dir, cwd, command, skipped }) => {
        if (skipped) return skipped
        const start = cwd === dir ? '' : `, started in ${shown(cwd)}`
        return `${command} in ${shown(dir)}${start}`
      })
      return [project, all.join(' + ')]
    })
    expect(Object.fromEntries(found)).toEqual(installs)
  })

  it('has the reason when a project is installed nowhere, not when it is only in some places', () => {
    write('package.json', members('packages/*'))
    write('yarn.lock', YARN_4)
    write('templates/a/package.json')
    // A workspace that Yarn refuses to install, and another one with a link to its member.
    write('tools/x/package.json', members('apps/*'))
    write('tools/x/node_modules/left/package.json')
    for (const name of ['a', 'b']) write(`tools/x/apps/${name}/package.json`)
    write('site/pnpm-workspace.yaml', yaml('libs/*'))
    write('site/pnpm-lock.yaml')
    link('tools/x/apps/b', 'site/libs/b')

    const asked = places()
    const why = (project: string) => asked.whyNotInstalled(join(root, project))
    expect(why('packages/a')).toBeUndefined()
    expect(why('templates/a')).toBe(NEVER)
    expect(why('tools/x/apps/a')).toBe('refusedByYarn')
    expect(asked.of(join(root, 'tools/x/apps/b'))).toMatchObject([
      { skipped: 'refusedByYarn' },
      { dir: join(root, 'site') },
    ])
    expect(why('tools/x/apps/b')).toBeUndefined()
  })

  describe('a project that Yarn takes for a part of the one above it', () => {
    const skipped = (project: string) => places().of(join(root, project))[0].skipped

    beforeEach(() => {
      write('package.json', members('packages/*'))
      write('yarn.lock', YARN_4)
      write('packages/a/package.json')
      write('tools/x/package.json')
      write('tools/x/node_modules/left/package.json')
    })

    it('is refused when no workspace lists it and it has no yarn.lock', () => {
      expect(skipped('tools/x')).toBe('refusedByYarn')
      expect(skipped('packages/a')).toBeUndefined()
      expect(skipped('.')).toBeUndefined()

      write('tools/x/yarn.lock', '')
      expect(skipped('tools/x')).toBeUndefined()
    })

    it('is refused below a project that is no workspace too, and where inup is started', () => {
      write('package.json')
      rmSync(join(root, 'tools/x/node_modules'), { recursive: true })
      expect(skipped('tools/x')).toBe('refusedByYarn')
      const started = places('yarn', { start: 'tools/x' })
      expect(started.of(join(root, 'tools/x'))[0].skipped).toBe('refusedByYarn')
    })

    it('is started when it says itself that it uses Yarn: then the error is worth seeing', () => {
      write('tools/x/package.json', { packageManager: 'yarn@4.12.0' })
      expect(skipped('tools/x')).toBeUndefined()
    })

    it('is no matter for Yarn 1, nor for another package manager', () => {
      write('tools/x/package-lock.json', '{}')
      expect(skipped('tools/x')).toBeUndefined()

      rmSync(join(root, 'tools/x/package-lock.json'))
      write('yarn.lock', YARN_1)
      expect(skipped('tools/x')).toBeUndefined()
    })
  })

  it('gives all members of a workspace the same place, and keeps it when lockfiles appear', () => {
    write('pnpm-workspace.yaml', yaml('packages/*'))
    const asked = places()
    const [place] = asked.of(join(root, 'packages', 'a'))
    expect(place.packageManager.name).toBe('pnpm')

    write('yarn.lock', YARN_4)
    write('pnpm-workspace.yaml', yaml())
    expect(asked.of(join(root, 'packages', 'a'))[0]).toBe(place)
    expect(asked.of(join(root, 'packages', 'b'))[0]).toBe(place)
    expect(asked.of(root)[0]).toBe(place)
  })

  it('keeps leaving out what was never installed when that changes during the run', () => {
    write('package.json', members('packages/*'))
    write('templates/a/package.json')
    const asked = places()
    const [place] = asked.of(join(root, 'templates', 'a'))
    expect(place.skipped).toBe(NEVER)

    write('templates/a/package-lock.json', '{}')
    write('templates/a/node_modules/left/package.json')
    expect(asked.of(join(root, 'templates', 'a'))[0]).toBe(place)
    expect(places().of(join(root, 'templates', 'a'))[0].skipped).toBeUndefined()
  })

  it('sees the workspace around a project, and the folder it is started in, through links', () => {
    write('repo/package.json', members('packages/*'))
    write('repo/sources/a/package.json')
    write('repo/sources/a/nested/package.json')
    symlinkSync(join(root, 'repo', 'sources', 'a'), join(root, 'shortcut'), 'junction')
    const asked = places('npm', { start: 'shortcut' })
    expect(asked.of(join(root, 'shortcut'))[0].skipped).toBeUndefined()
    expect(asked.of(join(root, 'shortcut', 'nested'))[0].skipped).toBe(NEVER)
    expect(places().of(join(root, 'shortcut'))[0].skipped).toBe(NEVER)
  })

  it('knows a member that is a link, and one that is reached through a link', () => {
    write('repo/pnpm-workspace.yaml', yaml('packages/*'))
    write('repo/pnpm-lock.yaml')
    write('repo/packages/a/package.json')
    write('repo/sources/b/package.json')
    link('repo/sources/b', 'repo/packages/b')
    link('repo/packages/a', 'repo/apps/web/shared')
    link('repo/packages/a', 'shortcut')
    link('repo', 'same-repo')

    const asked = places()
    const [place] = asked.of(join(root, 'repo', 'packages', 'a'))
    expect(place.dir).toBe(join(root, 'repo'))
    for (const path of ['repo/packages/b', 'repo/apps/web/shared', 'shortcut', 'same-repo']) {
      expect(asked.of(join(root, path))[0]).toBe(place)
    }
    expect(asked.of(join(root, 'same-repo', 'packages', 'a'))[0]).toBe(place)

    // Nobody walks through node_modules to find links there.
    link('repo/packages/a', 'repo/node_modules/a')
    expect(asked.of(join(root, 'repo', 'node_modules', 'a'))[0]).toBe(place)
  })
})
