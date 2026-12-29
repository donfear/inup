import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InstallPlaces } from '../../../src/shared/install-places'
import { PackageManagerDetector } from '../../../src/shared/package-manager'
import type { PackageManager } from '../../../src/shared/types'
import { findMembers, findWorkspaces } from '../../../src/shared/workspace'
import { WorkspaceMembers } from '../../../src/shared/workspace-members'
import { isolateNpmConfig } from '../../helpers/isolate-npm-config'

// The home folder is the system's to say: a test makes one of its folders that.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: vi.fn(actual.homedir) }
})

/** How many folders were being read at the same time. */
const reading = vi.hoisted(() => ({ now: 0, most: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readdir = async (...args: Parameters<typeof actual.readdir>) => {
    reading.most = Math.max(reading.most, ++reading.now)
    return actual.readdir(...args).finally(() => reading.now--)
  }
  return { ...actual, readdir }
})

// As it is, but counted.
vi.mock('../../../src/shared/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/workspace')>()
  return { ...actual, findWorkspaces: vi.fn(actual.findWorkspaces) }
})

let root: string
let restoreNpmConfig: () => void

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-members-')))
  restoreNpmConfig = isolateNpmConfig(root)
})

afterEach(() => {
  vi.unstubAllEnvs()
  restoreNpmConfig()
  rmSync(root, { recursive: true, force: true })
})

const write = (path: string, content: unknown) => {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
}
const manifest = (folder: string, content: object) => write(join(folder, 'package.json'), content)
const link = (from: string, to: string) => {
  mkdirSync(dirname(join(root, to)), { recursive: true })
  symlinkSync(join(root, from), join(root, to), 'junction')
}

describe('findMembers', () => {
  const members = async (packageManager: PackageManager = 'npm') =>
    (await findMembers(root, packageManager)).map((folder) =>
      relative(root, folder).split(sep).join('/')
    )

  it('has what the list names, wherever a scan would not look', async () => {
    manifest('.', { workspaces: ['packages/*', 'lib', '!packages/left'] })
    for (const folder of ['packages/b', 'packages/a', 'packages/left', 'lib', 'other']) {
      manifest(folder, {})
    }
    manifest('packages/a/node_modules/dep', {})
    write('packages/a.txt', 'no folder')

    expect(await members()).toEqual(['lib', 'packages/a', 'packages/b'])
  })

  it('looks into hidden folders only when the list names them', async () => {
    manifest('.', { workspaces: ['**'] })
    manifest('.hidden/a', {})
    manifest('.tools/b', {})

    expect(await members()).toEqual([])

    manifest('.', { workspaces: ['**', '.tools/*'] })
    expect(await members()).toEqual(['.tools/b'])
  })

  it('reads a few folders at a time, however many there are', async () => {
    manifest('.', { workspaces: ['**'] })
    manifest('target/7/app', {})
    for (let i = 0; i < 60; i++) mkdirSync(join(root, `target/${i}/deps`), { recursive: true })
    reading.most = 0

    // Without a package.json they are no members. Trying to read each one takes as long again.
    expect(await members()).toEqual(['target/7/app'])
    // All at once, the picker reacts to no key until the last one is read.
    expect(reading.most).toBeGreaterThan(1)
    expect(reading.most).toBeLessThanOrEqual(8)
  })

  it('tells of the links in the folders it reads, but not of those behind a link', async () => {
    manifest('.', { workspaces: ['packages/*', 'lib/**'] })
    manifest('elsewhere/a', {})
    link('elsewhere/a', 'packages/a')
    link('elsewhere/a', 'lib/deep/again')
    link('packages', 'packages/up')
    link('elsewhere', 'elsewhere/a/behind')
    link('elsewhere/a', 'other/a')
    const told: string[] = []
    const shown = (path: string) => relative(root, path).split(sep).join('/')
    await findMembers(root, 'npm', undefined, (links) => {
      for (const { path, target } of links) told.push(`${shown(path)} to ${shown(target)}`)
    })
    expect(told.sort()).toEqual([
      'lib/deep/again to elsewhere/a',
      'packages/a to elsewhere/a',
      'packages/up to packages',
    ])
  })

  it('follows a link to a member once, and never up', async () => {
    write('pnpm-workspace.yaml', 'packages: ["packages/**"]')
    manifest('elsewhere/a', {})
    link('elsewhere/a', 'packages/a')
    link('elsewhere/a', 'packages/again')
    link('packages', 'packages/b/up')

    const found = await members('pnpm')

    expect(found.filter((path) => path.includes('up'))).toEqual([])
    expect(found.filter((path) => path.startsWith('packages/a'))).toHaveLength(1)
  })

  // Windows has no such permissions, and root may list everything.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'passes over a folder that it may not list',
    async () => {
      manifest('.', { workspaces: ['packages/**'] })
      manifest('packages/a', {})
      manifest('packages/closed/b', {})
      chmodSync(join(root, 'packages/closed'), 0o000)
      try {
        // Its own name matches, but nothing in it can be seen.
        expect(await members()).toEqual(['packages/a', 'packages/closed'])
      } finally {
        chmodSync(join(root, 'packages/closed'), 0o755)
      }
    }
  )

  it('takes nothing out of node_modules, however deep the pattern goes', async () => {
    manifest('.', { workspaces: ['**'] })
    manifest('packages/a', {})
    manifest('packages/a/node_modules/dep', {})

    expect(await members()).toEqual(['packages/a'])
  })

  it.each([
    ['Yarn 4', { packageManager: 'yarn@4.19.0' }, ''],
    ['a Yarn of no known version', {}, ''],
  ])('counts the root for %s', async (_, fields) => {
    manifest('.', { workspaces: ['packages/*'], ...fields })
    manifest('packages/a', {})

    expect(await members('yarn')).toEqual(['', 'packages/a'])
  })

  it('does not count the root for Yarn 1, which asks the registry for it', async () => {
    manifest('.', { workspaces: ['packages/*'], packageManager: 'yarn@1.22.22' })
    manifest('packages/a', {})

    expect(await members('yarn')).toEqual(['packages/a'])
  })

  it('counts the root for pnpm', async () => {
    write('pnpm-workspace.yaml', 'packages: [packages/*]')
    manifest('packages/a', {})

    expect(await members('pnpm')).toEqual(['', 'packages/a'])
  })

  it('has none where there is no list', async () => {
    manifest('.', {})

    expect(await members()).toEqual([])
    expect(await members('pnpm')).toEqual([])
  })
})

describe('WorkspaceMembers', () => {
  const NPM = PackageManagerDetector.getInfo('npm')

  /** What the dependency of the project in `folder` is. */
  async function use(folder: string, name: string, spec: string, packageManager = NPM) {
    const members = new WorkspaceMembers(new InstallPlaces(packageManager, { cwd: root }), root)
    await members.load(root, true)
    await members.load(join(root, folder))
    const result = members.use(join(root, folder, 'package.json'), name, spec)
    return { result, withheld: members.notLookedUp, fetched: members.fromRegistry }
  }

  beforeEach(() => {
    write('package-lock.json', '{}')
    manifest('.', { name: 'root', private: true, workspaces: ['packages/*'] })
    manifest('packages/app', { name: 'app' })
  })

  it.each([
    ['^1.0.0', '1.2.0', 'linked'],
    ['~1.2.0', '1.2.3', 'linked'],
    ['1.2.0', '1.2.0', 'linked'],
    ['=1.2.0', '1.2.0', 'linked'],
    ['v1.2.0', '1.2.0', 'linked'],
    ['>=1.0.0', '3.0.0', 'linked'],
    ['^1.0.0', '2.0.0', 'registry'],
    // A prerelease only fits a range that names one, as for the package managers.
    ['^1.0.0', '1.1.0-beta.1', 'registry'],
    ['^1.1.0-beta.0', '1.1.0-beta.1', 'linked'],
    ['^0.2.0', '0.3.0', 'registry'],
  ])('takes %s of a member that is %s as %s', async (spec, version, expected) => {
    manifest('packages/ui', { name: 'ui', version })

    expect((await use('packages/app', 'ui', spec)).result).toBe(expected)
  })

  it.each([
    ['has no version', {}],
    ['has a version that is no text', { version: 1 }],
  ])('takes a member that %s from the registry', async (_, fields) => {
    manifest('packages/ui', { name: 'ui', ...fields })

    const { result, fetched } = await use('packages/app', 'ui', '^1.0.0')

    expect(result).toBe('registry')
    expect(fetched).toEqual([
      '`ui` ^1.0.0 in packages/app/package.json (packages/ui has no version)',
    ])
  })

  it('looks a private member up for a version that it does not have, as the tools do', async () => {
    manifest('packages/ui', { name: 'ui', version: '0.0.0', private: true })

    const { result, withheld, fetched } = await use('packages/app', 'ui', '^1.0.0')

    expect(result).toBe('registry')
    expect(withheld).toEqual([])
    expect(fetched).toEqual(['`ui` ^1.0.0 in packages/app/package.json (packages/ui is 0.0.0)'])
  })

  it('looks it up for a project that is no member, too', async () => {
    manifest('packages/ui', { name: 'ui', version: '0.0.0', private: true })
    manifest('examples/one', {})

    expect((await use('examples/one', 'ui', '^1.0.0')).result).toBe('registry')
  })

  it('keeps the name of a private member that fits and that pnpm does not link', async () => {
    rmSync(join(root, 'package-lock.json'))
    manifest('.', { name: 'root', private: true, packageManager: 'pnpm@12.31.0' })
    write('pnpm-workspace.yaml', 'packages: [packages/*]')
    manifest('packages/ui', { name: 'ui', version: '1.0.0', private: true })

    const { result, withheld } = await use(
      'packages/app',
      'ui',
      '^1.0.0',
      PackageManagerDetector.getInfo('pnpm')
    )

    expect(result).toBe('withheld')
    expect(withheld).toEqual([
      '`ui` ^1.0.0 in packages/app/package.json: packages/ui is 1.0.0 and private, and is not linked here',
    ])
  })

  it('lists what it did not look up in the order of the files', async () => {
    rmSync(join(root, 'package-lock.json'))
    manifest('.', { name: 'root', private: true, packageManager: 'pnpm@12.31.0' })
    write('pnpm-workspace.yaml', 'packages: [packages/*]')
    manifest('packages/ui', { name: 'ui', version: '1.0.0', private: true })
    const pnpm = PackageManagerDetector.getInfo('pnpm')
    const members = new WorkspaceMembers(new InstallPlaces(pnpm, { cwd: root }), root)
    await members.load(root, true)

    for (const folder of ['packages/b', 'packages/c', 'packages/a']) {
      members.use(join(root, folder, 'package.json'), 'ui', '^1.0.0')
    }

    expect(members.notLookedUp.map((line) => line.split(': ')[0])).toEqual(
      ['a', 'b', 'c'].map((one) => `\`ui\` ^1.0.0 in packages/${one}/package.json`)
    )
  })

  it('names the folder that inup is started in as `.`', async () => {
    rmSync(join(root, 'package-lock.json'))
    manifest('.', { name: 'ui', version: '1.0.0', private: true, packageManager: 'pnpm@12.31.0' })
    write('pnpm-workspace.yaml', 'packages: [packages/*]')

    const { withheld } = await use(
      'packages/app',
      'ui',
      '^1.0.0',
      PackageManagerDetector.getInfo('pnpm')
    )

    expect(withheld).toEqual([expect.stringContaining(': . is 1.0.0 and private')])
  })

  it('keeps a private name in the folder, whichever member of the name it is', async () => {
    manifest('packages/a', { name: 'ui', version: '0.5.0' })
    manifest('packages/b', { name: 'ui', version: '1.0.0', private: true })
    manifest('examples/one', {})

    expect((await use('examples/one', 'ui', '^1.0.0')).result).toBe('withheld')
  })

  // Somebody's `package.json` with `workspaces`, further up than the repository goes.
  describe('a workspace above the repository', () => {
    beforeEach(() => {
      manifest('packages/ui', { name: 'ui', version: '1.0.0', private: true })
      manifest('repo/app', {})
    })
    afterEach(() => {
      vi.mocked(homedir).mockReset()
    })

    async function above(folder: string) {
      const cwd = join(root, folder)
      const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd }), cwd)
      await members.load(cwd)
      return members.use(join(cwd, 'package.json'), 'ui', '^1.0.0')
    }

    it.each([
      ['has a .git folder', () => write('repo/.git/HEAD', '')],
      ['has a .git file, as a worktree does', () => write('repo/.git', 'gitdir: elsewhere')],
    ])('does not count where the repository %s', async (_, git) => {
      git()

      expect(await above('repo/app')).toBe('registry')
      expect(await above('repo')).toBe('registry')
    })

    it('counts where it is the repository itself', async () => {
      write('.git/HEAD', '')

      expect(await above('repo/app')).toBe('withheld')
    })

    it('counts where there is no repository to end at', async () => {
      expect(await above('repo/app')).toBe('withheld')
    })

    // As for the package manager: what lies in the home folder is no part of a project below it.
    it('does not count from the home folder, where there is no repository', async () => {
      vi.mocked(homedir).mockReturnValue(root)

      expect(await above('repo/app')).toBe('registry')
    })

    it('counts from the home folder for what is started in it', async () => {
      vi.mocked(homedir).mockReturnValue(join(root, 'examples'))
      manifest('examples', {})

      expect(await above('examples')).toBe('withheld')
    })
  })

  // `storybook` in `apps/storybook`, or an example folder called `jest`.
  describe('a package that declares its own name', () => {
    const own = async (version: string, packageManager = NPM) => {
      manifest('packages/ui', { name: 'ui', version, private: true })
      const { result, withheld, fetched } = await use('packages/ui', 'ui', '^1.0.0', packageManager)
      expect([withheld, fetched]).toEqual([[], []])
      return result
    }

    it('is given itself by npm when its version fits', async () => {
      expect(await own('1.0.0')).toBe('linked')
    })

    it('means the one on the registry when its version does not fit', async () => {
      expect(await own('0.0.0')).toBe('registry')
    })

    it('means the one on the registry with a Yarn that links nothing', async () => {
      rmSync(join(root, 'package-lock.json'))
      write('yarn.lock', '')
      write('.yarnrc.yml', 'enableTransparentWorkspaces: false')

      expect(await own('1.0.0', PackageManagerDetector.getInfo('yarn'))).toBe('registry')
    })

    it.each(['true', 'false'])(
      'means the one on the registry with pnpm, linkWorkspacePackages %s',
      async (linking) => {
        rmSync(join(root, 'package-lock.json'))
        manifest('.', { name: 'root', private: true, packageManager: 'pnpm@12.31.0' })
        write('pnpm-workspace.yaml', `packages: [packages/*]\nlinkWorkspacePackages: ${linking}\n`)

        expect(await own('1.0.0', PackageManagerDetector.getInfo('pnpm'))).toBe('registry')
      }
    )
  })

  // A peer range installs nothing: there is no other code to warn of.
  it('says nothing of a peer range that the member does not fit, and still of a dependency', async () => {
    manifest('packages/ui', { name: 'ui', version: '2.0.0' })
    const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd: root }), root)
    await members.load(join(root, 'packages/app'))
    const path = join(root, 'packages/app/package.json')

    expect(members.use(path, 'ui', '^0.1.0', 'peerDependencies')).toBe('registry')
    expect(members.fromRegistry).toEqual([])

    expect(members.use(path, 'ui', '^1.0.0', 'devDependencies')).toBe('registry')
    expect(members.fromRegistry).toEqual([
      '`ui` ^1.0.0 in packages/app/package.json (packages/ui is 2.0.0)',
    ])
  })

  it('keeps it for all that lies in the folder of the workspace, but not for what lies outside', async () => {
    manifest('packages/ui', { name: 'ui', version: '1.0.0', private: true })
    manifest('examples/one', {})

    expect((await use('examples/one', 'ui', '^1.0.0')).result).toBe('withheld')

    manifest('.', { name: 'root' })
    manifest('other', { workspaces: ['ui'] })
    manifest('other/ui', { name: 'ui', version: '1.0.0', private: true })
    expect((await use('examples/one', 'ui', '^1.0.0')).result).toBe('registry')
  })

  it.each([
    ['has no member at all', 'tools'],
    ['has other members', 'tools/packages/app'],
  ])('keeps it below a workspace inside its folder that %s', async (_, folder) => {
    manifest('packages/ui', { name: 'ui', version: '1.0.0', private: true })
    manifest('tools', { workspaces: ['packages/*'] })
    if (folder !== 'tools') manifest(folder, {})
    const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd: root }), root)

    await members.load(root, true)
    await members.load(join(root, folder), folder === 'tools')

    expect(members.use(join(root, folder, 'package.json'), 'ui', '^1.0.0')).toBe('withheld')
  })

  it('knows a member only in its own workspace', async () => {
    manifest('packages/ui', { name: 'ui', version: '1.0.0' })
    manifest('examples/one', {})

    const { result, fetched } = await use('examples/one', 'ui', '^1.0.0')

    expect(result).toBe('registry')
    expect(fetched).toEqual([])
  })

  // pnpm allows it, and links the one that fits.
  it.each([
    ['the first', '1.0.0', '0.5.0'],
    ['the last', '0.5.0', '1.0.0'],
  ])('links whichever of two members with one name fits, %s', async (_, first, last) => {
    manifest('packages/ui-v1', { name: 'ui', version: first, private: true })
    manifest('packages/ui-v2', { name: 'ui', version: last, private: true })

    expect((await use('packages/app', 'ui', '^1.0.0')).result).toBe('linked')
  })

  it('looks it up when none of two members with one name fits', async () => {
    manifest('packages/ui-v1', { name: 'ui', version: '0.5.0', private: true })
    manifest('packages/ui-v2', { name: 'ui', version: '2.0.0', private: true })

    expect((await use('packages/app', 'ui', '^1.0.0')).result).toBe('registry')
  })

  it('passes over a folder without a manifest that it can read', async () => {
    write('packages/broken/package.json', '{')
    write('packages/empty/index.js', '')
    manifest('packages/nameless', {})

    expect((await use('packages/app', 'ui', '^1.0.0')).result).toBe('registry')
  })

  it('knows the members from a member', async () => {
    manifest('packages/ui', { name: 'ui', version: '1.0.0' })
    const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd: root }), root)

    await members.load(join(root, 'packages/app'))

    expect(members.use(join(root, 'packages/app/package.json'), 'ui', '^1.0.0')).toBe('linked')
    expect([...members.linked]).toEqual(['ui'])
  })

  it('looks up what does not fit, whichever pnpm this is', async () => {
    rmSync(join(root, 'package-lock.json'))
    write('pnpm-workspace.yaml', 'packages: [packages/*]')
    manifest('packages/ui', { name: 'ui', version: '2.0.0' })

    const pnpm = PackageManagerDetector.getInfo('pnpm')

    expect((await use('packages/app', 'ui', '^1.0.0', pnpm)).result).toBe('registry')
  })

  // `inup` started in such a folder reads nothing else, and nothing above it may have been read.
  it('keeps a private name in a folder that is no member, without the root being read first', async () => {
    manifest('packages/ui', { name: 'ui', version: '1.0.0', private: true })
    manifest('examples/one', {})
    const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd: root }), root)

    await members.load(join(root, 'examples/one'))

    const path = join(root, 'examples/one/package.json')
    expect(members.use(path, 'ui', '^1.0.0')).toBe('withheld')
  })

  it('keeps no name of a workspace that the folder does not lie in', async () => {
    manifest('.', { name: 'root' })
    manifest('other', { workspaces: ['ui'] })
    manifest('other/ui', { name: 'ui', version: '1.0.0', private: true })
    manifest('examples/one', {})
    const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd: root }), root)

    await members.load(join(root, 'other'), true)
    await members.load(join(root, 'examples/one'))

    const path = join(root, 'examples/one/package.json')
    expect(members.use(path, 'ui', '^1.0.0')).toBe('registry')
  })

  // Thousands of members can lie under one root: what lists each of them needs no second look.
  it('asks which workspaces list a folder only where one around it is still unread', async () => {
    for (const name of ['a', 'b', 'c']) manifest(`packages/${name}`, { name })
    const members = new WorkspaceMembers(new InstallPlaces(NPM, { cwd: root }), root)
    await members.load(root, true)
    vi.mocked(findWorkspaces).mockClear()

    for (const name of ['a', 'b', 'c']) await members.load(join(root, 'packages', name))

    expect(findWorkspaces).not.toHaveBeenCalled()
  })

  describe('a workspace below one that is read already', () => {
    const ui = { name: 'ui', version: '1.0.0', private: true }

    async function below(folder: string, declaresMembers = false, packageManager = NPM) {
      const members = new WorkspaceMembers(new InstallPlaces(packageManager, { cwd: root }), root)
      await members.load(root, true)
      await members.load(join(root, folder), declaresMembers)
      return members.use(join(root, folder, 'package.json'), 'ui', '^1.0.0')
    }

    it('is read for a folder that it lists', async () => {
      manifest('tools', { workspaces: ['packages/*'] })
      manifest('tools/packages/ui', ui)
      manifest('tools/packages/app', {})

      expect(await below('tools/packages/app')).toBe('linked')
    })

    it('is read for its root, which declares the members', async () => {
      manifest('tools', { workspaces: ['packages/*'] })
      manifest('tools/packages/ui', ui)

      expect(await below('tools', true)).toBe('linked')
    })

    it('is read for its root, where only pnpm-workspace.yaml names the members', async () => {
      rmSync(join(root, 'package-lock.json'))
      write('pnpm-workspace.yaml', 'packages: [packages/*]\nlinkWorkspacePackages: true\n')
      write('tools/pnpm-workspace.yaml', 'packages: [packages/*]\nlinkWorkspacePackages: true\n')
      manifest('tools', { packageManager: 'pnpm@12.31.0' })
      manifest('tools/packages/ui', ui)

      const pnpm = PackageManagerDetector.getInfo('pnpm')
      expect(await below('tools', false, pnpm)).toBe('linked')
    })
  })

  it('names the version of pnpm as what is missing', async () => {
    rmSync(join(root, 'package-lock.json'))
    write('pnpm-workspace.yaml', 'packages: [packages/*]')
    manifest('packages/ui', { name: 'ui', version: '1.0.0' })

    const { result, withheld } = await use(
      'packages/app',
      'ui',
      '^1.0.0',
      PackageManagerDetector.getInfo('pnpm')
    )

    expect(result).toBe('withheld')
    expect(withheld).toEqual([
      '`ui` ^1.0.0 in packages/app/package.json: packages/ui is 1.0.0, and only "packageManager" in package.json can say whether this pnpm links it',
    ])
  })
})
