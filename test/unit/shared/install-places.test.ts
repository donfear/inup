import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

const YARN_1 = '# yarn lockfile v1\n'
const YARN_4 = '__metadata:\n  version: 9\n'
const members = (...globs: string[]) => ({ workspaces: globs })
const yaml = (...globs: string[]) => JSON.stringify({ packages: globs })

interface Row {
  name: string
  /** Beside a package.json for each project that is asked about. */
  files: Record<string, string | object>
  /** Project to `<command> in <folder>`, with `, started in <folder>` when that is another one. */
  installs: Record<string, string>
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
    name: 'one without a lockfile in its own folder too, with the package manager above it',
    files: {
      'repo/package.json': members('packages/*'),
      'repo/yarn.lock': YARN_1,
      'plain/package.json': {},
      'plain/bun.lock': '',
    },
    installs: {
      'repo/tools/x': `${YARN} in repo/tools/x`,
      // Nothing in the folder above is for it: that package.json lists no members.
      'plain/tools/x': `${BUN} in plain/tools/x`,
      other: `${NPM} in other`,
    },
  },
  {
    name: 'an excluded folder like one that no workspace lists',
    files: { 'package.json': members('packages/*', '!packages/old'), 'package-lock.json': '{}' },
    installs: { 'packages/a': `${NPM} in .`, 'packages/old': `${NPM} in packages/old` },
  },
  {
    name: 'a pnpm project in the folder of a pnpm workspace that does not list it',
    files: {
      'pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm-lock.yaml': '',
      'examples/locked/pnpm-lock.yaml': '',
      'examples/npm/package-lock.json': '{}',
      'examples/root/pnpm-workspace.yaml': 'nodeLinker: hoisted',
    },
    installs: {
      'examples/locked': `${PNPM} --ignore-workspace in examples/locked`,
      'examples/bare': `${PNPM} --ignore-workspace in examples/bare`,
      'examples/npm': `${NPM} in examples/npm`,
      // The nearest pnpm-workspace.yaml is its own.
      'examples/root': `${PNPM} in examples/root`,
    },
  },
  {
    name: 'a pnpm workspace whose file has settings only',
    files: { 'pnpm-workspace.yaml': 'nodeLinker: hoisted', 'pnpm-lock.yaml': '' },
    installs: { '.': `${PNPM} in .`, docs: `${PNPM} --ignore-workspace in docs` },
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
    },
    installs: {
      'yarn/packages/a': `${YARN} in yarn`,
      'yarn/libs/a': `${YARN} in yarn/libs/a`,
      // pnpm doesn't read `workspaces`.
      'pnpm/packages/a': `${PNPM} --ignore-workspace in pnpm/packages/a`,
      'pnpm/libs/a': `${PNPM} in pnpm`,
    },
  },
  {
    name: 'a project that two workspaces list at the nearer one',
    files: {
      'pnpm-workspace.yaml': yaml('**'),
      'pnpm-lock.yaml': '',
      'site/package.json': members('apps/*'),
      'site/yarn.lock': YARN_1,
      'lib/package.json': members('apps/*'),
      'npm/package.json': members('**'),
      'npm/package-lock.json': '{}',
      'npm/inner/pnpm-workspace.yaml': yaml('p/*'),
    },
    installs: {
      'site/apps/a': `${YARN} in site`,
      // Without a lockfile it is pnpm's, which doesn't read that list.
      'lib/apps/a': `${PNPM} in .`,
      'npm/inner/p/a': `${PNPM} in npm/inner`,
      'npm/inner/q/a': `${NPM} in npm`,
    },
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
      'bun/bun.lock': '',
      'yarn1/yarn.lock': YARN_1,
      'yarn4/yarn.lock': YARN_4,
      'pnpm/pnpm-workspace.yaml': yaml('packages/*'),
      'pnpm/packages/x/pnpm-workspace.yaml': yaml('inner/*'),
      'pnpm/pnpm-lock.yaml': '',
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
      'pnpm/packages/x': `${PNPM} in pnpm/packages/x`,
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
    installs: { 'site/apps/a': `${YARN} in site` },
  },
  {
    name: 'the package manager of the run where nothing names one',
    files: { 'package.json': members('packages/*') },
    installs: { 'packages/a': `${BUN} in .`, 'tools/x': `${BUN} in tools/x` },
    run: 'bun',
  },
  {
    name: '--package-manager npm everywhere, by the list that npm reads',
    files: {
      'package.json': members('packages/*'),
      'pnpm-workspace.yaml': yaml('libs/*'),
      'pnpm-lock.yaml': '',
      'examples/yarn/yarn.lock': YARN_4,
    },
    installs: {
      'packages/a': `${NPM} in .`,
      'libs/a': `${NPM} in libs/a`,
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
    },
    installs: {
      'packages/a': `${PNPM} --ignore-workspace in packages/a`,
      'libs/a': `${PNPM} in .`,
    },
    run: 'pnpm',
    forAll: true,
  },
]

describe('InstallPlaces', () => {
  let root: string

  const write = (path: string, content: string | object = {}) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const places = (run: PackageManager = 'npm', forAll?: true) =>
    new InstallPlaces(PackageManagerDetector.getInfo(run), forAll)
  const shown = (folder: string) => folder.slice(root.length + 1).replaceAll('\\', '/') || '.'

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-places-')))
    // Nothing above can answer.
    mkdirSync(join(root, '.git'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it.each(ROWS)('installs $name', ({ files, installs, run, forAll }) => {
    for (const project of Object.keys(installs)) write(join(project, 'package.json'))
    for (const [path, content] of Object.entries(files)) write(path, content)

    const asked = places(run, forAll)
    const found = Object.keys(installs).map((project) => {
      const { dir, cwd, command, refusal } = asked.of(join(root, project))
      expect(refusal).toBeUndefined()
      const start = cwd === dir ? '' : `, started in ${shown(cwd)}`
      return [project, `${command} in ${shown(dir)}${start}`]
    })
    expect(Object.fromEntries(found)).toEqual(installs)
  })

  describe('a project that Yarn takes for a part of the one above it', () => {
    const refusal = (project: string) => places().of(join(root, project)).refusal

    beforeEach(() => {
      write('package.json', members('packages/*'))
      write('yarn.lock', YARN_4)
      write('packages/a/package.json')
      write('tools/x/package.json')
    })

    it('is refused when no workspace lists it and it has no yarn.lock', () => {
      expect(refusal('tools/x')).toContain('create an empty yarn.lock')
      expect(refusal('packages/a')).toBeUndefined()
      expect(refusal('.')).toBeUndefined()

      write('tools/x/yarn.lock', '')
      expect(refusal('tools/x')).toBeUndefined()
    })

    it('is started when it says itself that it uses Yarn: then the error is worth seeing', () => {
      write('tools/x/package.json', { packageManager: 'yarn@4.12.0' })
      expect(refusal('tools/x')).toBeUndefined()
    })

    it('is no matter for Yarn 1, nor for another package manager', () => {
      write('tools/x/package-lock.json', '{}')
      expect(refusal('tools/x')).toBeUndefined()

      rmSync(join(root, 'tools/x/package-lock.json'))
      write('yarn.lock', YARN_1)
      expect(refusal('tools/x')).toBeUndefined()
    })
  })

  it('gives all members of a workspace the same place, and keeps it when lockfiles appear', () => {
    write('pnpm-workspace.yaml', yaml('packages/*'))
    const asked = places()
    const place = asked.of(join(root, 'packages', 'a'))
    expect(place.packageManager.name).toBe('pnpm')

    write('yarn.lock', YARN_4)
    write('pnpm-workspace.yaml', yaml())
    expect(asked.of(join(root, 'packages', 'a'))).toBe(place)
    expect(asked.of(join(root, 'packages', 'b'))).toBe(place)
    expect(asked.of(root)).toBe(place)
  })

  it('knows a member that is a link, and one that is reached through a link', () => {
    write('repo/pnpm-workspace.yaml', yaml('packages/*'))
    write('repo/pnpm-lock.yaml')
    write('repo/packages/a/package.json')
    write('repo/sources/b/package.json')
    const link = (target: string, path: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      symlinkSync(join(root, target), join(root, path), 'junction')
    }
    link('repo/sources/b', 'repo/packages/b')
    link('repo/packages/a', 'repo/apps/web/shared')
    link('repo/packages/a', 'shortcut')
    link('repo', 'same-repo')

    const asked = places()
    const place = asked.of(join(root, 'repo', 'packages', 'a'))
    expect(place.dir).toBe(join(root, 'repo'))
    for (const path of ['repo/packages/b', 'repo/apps/web/shared', 'shortcut', 'same-repo']) {
      expect(asked.of(join(root, path))).toBe(place)
    }
    expect(asked.of(join(root, 'same-repo', 'packages', 'a'))).toBe(place)
  })
})
