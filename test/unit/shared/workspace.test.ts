import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PackageManager } from '../../../src/shared/types'
import {
  canHoldMembers,
  findListingRoot,
  findPnpmWorkspace,
  findWorkspaces,
  findWorkspacesAround,
} from '../../../src/shared/workspace'

describe('workspace', () => {
  let root: string
  const write = (path: string, content: string | object) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const listing = (path: string, packageManager: PackageManager = 'npm') => {
    const found = findListingRoot(join(root, path), () => packageManager)
    return {
      root: found.root?.slice(root.length + 1),
      unreadable: found.unreadable.map(({ message }) => message.replace(root, '<root>')),
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-workspace-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  // Each row was tried with npm 10 and 12, Bun 1.5, pnpm 11 and 12, Yarn 1 and 4. `yes` names those
  // that count the folder as a member.
  const ALL = ['npm', 'bun', 'pnpm', 'yarn 1', 'yarn 4']
  const GLOBS: [globs: string[], dir: string, yes: string[]][] = [
    [['packages/*'], 'packages/app', ALL],
    [[], 'packages/app', []],
    [['packages/*'], 'examples/app', []],
    [['packages/*'], 'packages/app/fixtures/x', []],
    [['packages/app'], 'packages/app', ALL],
    [['./packages/*'], 'packages/app', ALL],
    [['/packages/*'], 'packages/app', ['npm']],
    [['packages/*/'], 'packages/app', ALL],
    [['{packages,libs}/*'], 'packages/app', ALL],
    [['packages/**'], 'packages/a/b', ALL],
    [['packages/**'], 'packages', ['npm', 'bun', 'pnpm', 'yarn 1']],
    [['*'], '.app', []],
    [['.app'], '.app', ALL],
    [['packages/*', '!packages/app'], 'packages/app', ['yarn 1']],
    [['!packages/app', 'packages/*'], 'packages/app', ['yarn 1']],
    [['packages/*', '!./packages/app'], 'packages/app', ['yarn 1']],
    [['packages/*', '!/packages/app'], 'packages/app', ['bun', 'pnpm', 'yarn 1', 'yarn 4']],
    [['packages/*', '!packages/app/**'], 'packages/app', ['yarn 1']],
    [['packages/**', '!packages/a'], 'packages/a/b', ['npm', 'bun', 'pnpm', 'yarn 1']],
    [['packages/*', '!**/app'], 'packages/app', ['yarn 1']],
    [['packages/*', '!packages/app', 'packages/app'], 'packages/app', ['npm', 'bun', 'yarn 1']],
    [['packages/*', '!packages/app', './packages/app/'], 'packages/app', ['npm', 'bun', 'yarn 1']],
    [['packages/*', '!packages/app', 'packages/*'], 'packages/app', ['yarn 1']],
    [['packages/*', '!packages/app', 'packages/{app,b}'], 'packages/app', ['yarn 1']],
    [['packages/app', '!packages/app', 'packages/*'], 'packages/app', ['bun', 'yarn 1']],
    [['packages/**', '!packages/x/**', 'packages/x/a'], 'packages/x/a', ['npm', 'bun', 'yarn 1']],
    [['packages/**', '!packages/x/**', 'packages/x/a'], 'packages/x/b', ['npm', 'yarn 1']],
    [['packages/**', '!packages/x/**', 'packages/x/*'], 'packages/x/a', ['npm', 'yarn 1']],
    [
      ['packages/*', '!packages/a', '!packages/a/**', 'packages/a'],
      'packages/a',
      ['bun', 'yarn 1'],
    ],
  ]

  it.each(GLOBS)('%j and %s: %j', (globs, dir, yes) => {
    write('w/package.json', { workspaces: globs })
    write('object/package.json', { workspaces: { packages: globs } })
    for (const packageManager of ['npm', 'bun'] as const) {
      const isMember = yes.includes(packageManager)
      expect(listing(join('w', dir), packageManager).root).toBe(isMember ? 'w' : undefined)
      expect(listing(join('object', dir), packageManager).root).toBe(
        isMember ? 'object' : undefined
      )
    }

    const lockfiles = { 'yarn 1': '# yarn lockfile v1\n', 'yarn 4': '__metadata:\n  version: 9\n' }
    for (const [version, lockfile] of Object.entries(lockfiles)) {
      for (const form of ['w', 'object']) {
        write(`${form}/yarn.lock`, lockfile)
        const expected = yes.includes(version) ? form : undefined
        expect(listing(join(form, dir), 'yarn').root).toBe(expected)
      }
    }

    write('pnpm/pnpm-workspace.yaml', JSON.stringify({ packages: globs }))
    expect(findPnpmWorkspace(join(root, 'pnpm', dir))).toEqual({
      root: join(root, 'pnpm'),
      file: join(root, 'pnpm', 'pnpm-workspace.yaml'),
      settings: { packages: globs },
      lists: yes.includes('pnpm'),
    })
  })

  it('takes the nearest package.json that lists the package', () => {
    write('w/package.json', { workspaces: ['**'] })
    write('w/inner/package.json', { workspaces: ['p/*', 1] })

    expect(listing('w/inner/p/app').root).toBe(join('w', 'inner'))
    expect(listing('w/inner/other').root).toBe('w')
    expect(listing('w').root).toBeUndefined()
  })

  it('names the package.json files that cannot be read, up to the one that lists the package', () => {
    write('package.json', '')
    write('w/package.json', { workspaces: ['**'] })
    write('w/a/package.json', '{ "workspaces": [')

    const broken = `could not read ${join('<root>', 'w', 'a', 'package.json')} (it is not valid JSON)`
    expect(listing('w/a/b/c')).toEqual({ root: 'w', unreadable: [broken] })
    // The package's own file says nothing about that.
    expect(listing('w/a')).toEqual({ root: 'w', unreadable: [] })
  })

  it('looks no further than the first pnpm-workspace.yaml, as pnpm does', () => {
    write('w/pnpm-workspace.yaml', 'packages: ["**"]')
    write('w/inner/pnpm-workspace.yaml', 'nodeLinker: hoisted')
    write('empty/pnpm-workspace.yaml', '')

    const inner = { root: join(root, 'w', 'inner'), lists: false }
    expect(findPnpmWorkspace(join(root, 'w', 'inner'))).toMatchObject(inner)
    expect(findPnpmWorkspace(join(root, 'w', 'inner', 'app'))).toMatchObject(inner)
    expect(findPnpmWorkspace(join(root, 'w', 'other'))).toMatchObject({
      root: join(root, 'w'),
      lists: true,
    })
    expect(findPnpmWorkspace(join(root, 'empty', 'app'))).toMatchObject({
      settings: {},
      lists: false,
    })
  })

  it('does not guess what a broken pnpm-workspace.yaml lists', () => {
    write('w/pnpm-workspace.yaml', 'packages: ["packages/*')
    const file = join(root, 'w', 'pnpm-workspace.yaml')

    expect(findPnpmWorkspace(join(root, 'w', 'packages', 'app'))).toEqual({
      root: join(root, 'w'),
      file,
      settings: {},
      lists: false,
      unreadable: expect.objectContaining({ file, reason: 'it is not valid YAML' }),
    })
  })

  describe('the workspaces that have a project in them', () => {
    const rootsOf = (path: string, packageManagerOf: (dir: string) => PackageManager) => {
      const found = findWorkspaces({ path: join(root, path) }, (dir) =>
        packageManagerOf(dir.slice(root.length + 1))
      )
      return found.map((workspace) => workspace.root.slice(root.length + 1).replaceAll('\\', '/'))
    }

    beforeEach(() => {
      write('w/pnpm-workspace.yaml', 'packages: [libs/*, both/*]')
      write('w/package.json', { workspaces: ['packages/*', 'both/*'] })
    })

    it('go by the file that the package manager at the root reads', () => {
      expect(rootsOf('w/libs/a', () => 'pnpm')).toEqual(['w'])
      expect(rootsOf('w/packages/a', () => 'pnpm')).toEqual([])
      expect(rootsOf('w/libs/a', () => 'yarn')).toEqual([])
      expect(rootsOf('w/packages/a', () => 'yarn')).toEqual(['w'])
      expect(rootsOf('w/both/a', () => 'bun')).toEqual(['w'])
      // The root itself: pnpm has it in its workspace, the others look for one above it.
      expect(rootsOf('w', () => 'pnpm')).toEqual(['w'])
      expect(rootsOf('w', () => 'npm')).toEqual([])
    })

    it('come with the nearest first', () => {
      write('w/both/site/package.json', { workspaces: ['apps/*'] })
      write('w/both/site/pnpm-workspace.yaml', 'packages: [libs/*]')
      const mixed = (dir: string) => (dir === 'w' ? 'npm' : 'pnpm')
      expect(rootsOf('w/both/site/libs/a', mixed)).toEqual(['w/both/site'])
      expect(rootsOf('w/both/site', mixed)).toEqual(['w/both/site', 'w'])

      write('w/pnpm-workspace.yaml', 'packages: ["**"]')
      const reversed = (dir: string) => (dir === 'w' ? 'pnpm' : 'yarn')
      expect(rootsOf('w/both/site/apps/a', reversed)).toEqual(['w/both/site', 'w'])
      expect(rootsOf('w/both/site/libs/a', reversed)).toEqual(['w'])
    })

    it('include the nearest pnpm-workspace.yaml that is broken, for pnpm and nobody else', () => {
      write('w/pnpm-workspace.yaml', 'packages: [')
      expect(rootsOf('w/tools/x', () => 'pnpm')).toEqual(['w'])
      expect(rootsOf('w/tools/x', () => 'npm')).toEqual([])
      write('w/tools/pnpm-workspace.yaml', 'packages: ["*"]')
      expect(rootsOf('w/tools/x', () => 'pnpm')).toEqual(['w/tools'])
    })

    it('leave out a package.json that cannot be read', () => {
      write('w/both/package.json', '{')
      expect(rootsOf('w/both/a', () => 'npm')).toEqual(['w'])
    })
  })

  it('finds the workspaces around a folder, listed or not, with what they list', () => {
    write('w/pnpm-workspace.yaml', 'packages: [libs/*]')
    write('w/package.json', { workspaces: { packages: ['packages/*', 1] } })
    write('w/settings/pnpm-workspace.yaml', '')
    write('w/settings/broken/package.json', '{')
    write('w/settings/broken/plain/package.json', {})
    const around = (path: string) =>
      findWorkspacesAround(join(root, path)).map((found) => ({
        ...found,
        root: found.root.slice(root.length + 1).replaceAll('\\', '/'),
      }))

    const outer = { root: 'w', globs: ['libs/*', 'packages/*'] }
    expect(around('w/settings/broken/plain/x')).toEqual([{ root: 'w/settings', globs: [] }, outer])
    expect(around('w/settings')).toEqual([outer])
    expect(around('w')).toEqual([])
  })

  it.each([
    ['packages/*', ['packages'], ['packages/a', 'other']],
    ['./packages/*/', ['packages'], ['other', 'other/packages']],
    ['/packages/*', ['packages'], ['other']],
    ['packages/*/lib', ['packages', 'packages/a'], ['packages/a/lib', 'packages/a/src']],
    ['packages/**', ['packages', 'packages/a', 'packages/a/b/c'], ['other', 'other/packages']],
    ['**/lib', ['packages', 'packages/a/b'], []],
    ['{a,b}/*', ['a', 'b'], ['c', 'a/x']],
    ['{a,b/c}/*', ['a', 'b', 'b/c'], []],
    ['!packages/**', [], ['packages', 'packages/a']],
    ['.', [], ['packages']],
  ])('looks for the members of %s in %j and not in %j', (glob, folders, others) => {
    for (const folder of folders)
      expect([folder, canHoldMembers(folder, [glob])]).toEqual([folder, true])
    for (const folder of others)
      expect([folder, canHoldMembers(folder, [glob])]).toEqual([folder, false])
  })

  it('keeps the warning about globs that some versions of Node.js print to itself', () => {
    const { matchesGlob } = posix
    vi.spyOn(posix, 'matchesGlob').mockImplementation((...args) => {
      process.emitWarning('glob is an experimental feature', 'ExperimentalWarning')
      return matchesGlob(...args)
    })
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    write('w/package.json', { workspaces: ['packages/*'] })

    expect(listing('w/packages/app').root).toBe('w')
    expect(posix.matchesGlob).toHaveBeenCalled()
    expect(emitWarning).not.toHaveBeenCalled()
    expect(process.emitWarning).toBe(emitWarning)
  })
})
